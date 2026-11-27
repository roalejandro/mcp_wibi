import type { SignInResult, WibiSession } from "../wibiAuth.js";
import { refreshRequestId } from "../wibiAuth.js";
import { isDefinitiveRefresh, WibiSessionExpiredError } from "../sessionErrors.js";
import { logSessionEvent } from "./sessionLog.js";

const REFRESH_SKEW_MS = 60_000;

export interface SessionRefreshStore {
  getSession(sessionId: string): Promise<WibiSession | undefined>;
  updateSession(sessionId: string, session: WibiSession): Promise<void>;
  revokeSession(sessionId: string): Promise<void>;
  /** Si falla, no se llama a la API: no hay una rotación que después no se pueda recuperar. */
  savePendingRefresh?(
    sessionId: string,
    operationId: string,
    generation: number
  ): Promise<void>;
}

/**
 * Un solo refresh WIBI en vuelo por sessionId.
 * El despliegue actual es una sola réplica de Node, así que el candado vive en memoria.
 */
export class WibiSessionCoordinator {
  private readonly inflight = new Map<string, Promise<WibiSession>>();

  constructor(
    private readonly store: SessionRefreshStore,
    private readonly refreshWithWibi: (refreshToken: string) => Promise<SignInResult>,
    private readonly confirmPersisted?: (refreshToken: string) => Promise<boolean>
  ) {}

  refresh(sessionId: string): Promise<WibiSession> {
    const existing = this.inflight.get(sessionId);
    if (existing) {
      logSessionEvent(sessionId, "single-flight", "joined");
      return existing;
    }

    const job = this.run(sessionId).finally(() => {
      if (this.inflight.get(sessionId) === job) this.inflight.delete(sessionId);
    });
    this.inflight.set(sessionId, job);
    return job;
  }

  private async run(sessionId: string): Promise<WibiSession> {
    const initial = await this.store.getSession(sessionId);
    if (!initial?.refreshToken) {
      await this.invalidate(sessionId);
      throw new WibiSessionExpiredError();
    }
    if (isFresh(initial)) {
      logSessionEvent(sessionId, "rotate", "already-fresh");
      return initial;
    }

    await this.rememberPending(sessionId, initial);

    const first = await this.tryRefresh(sessionId, initial);
    if (first.ok) return first.session;
    if (!first.invalid) {
      if (first.conflict) {
        const latest = await this.store.getSession(sessionId);
        if (latest?.refreshToken && latest.refreshToken !== initial.refreshToken && isFresh(latest)) {
          logSessionEvent(sessionId, "retry", "already-fresh");
          return latest;
        }
      }
      throw new Error(first.message);
    }

    const latest = await this.store.getSession(sessionId);
    if (latest?.refreshToken && latest.refreshToken !== initial.refreshToken) {
      if (isFresh(latest)) {
        logSessionEvent(sessionId, "retry", "already-fresh");
        return latest;
      }
      logSessionEvent(sessionId, "retry", "refresh-changed");
      const second = await this.tryRefresh(sessionId, latest);
      if (second.ok) return second.session;
      if (!second.invalid) throw new Error(second.message);
    }

    await this.invalidate(sessionId);
    throw new WibiSessionExpiredError();
  }

  private async tryRefresh(
    sessionId: string,
    current: WibiSession
  ): Promise<
    | { ok: true; session: WibiSession }
    | { ok: false; invalid: boolean; conflict: boolean; message: string }
  > {
    const result = await this.refreshWithWibi(current.refreshToken);
    if (result.kind !== "ok") {
      const message = result.kind === "error"
        ? result.message
        : "No se pudo renovar la sesión WIBI.";
      const code = result.kind === "error" ? result.errorCode : undefined;
      const invalid = result.kind === "error" && isDefinitiveRefresh({
        message,
        errorCode: result.errorCode,
        definitive: result.definitive,
        transient: result.transient,
      });
      const outcome = invalid ? "rejected" : code === "refresh_conflict" ? "conflict" : "transient";
      logSessionEvent(sessionId, "rotate", outcome, {
        code: code ?? "none",
        generation: current.tokenGeneration ?? 0,
      });
      return { ok: false, invalid, conflict: code === "refresh_conflict", message };
    }

    const merged = mergeRefreshedSession(current, result.session);
    if (merged.tokenGeneration === undefined) {
      merged.tokenGeneration = (current.tokenGeneration ?? 0) + 1;
    }
    await this.store.updateSession(sessionId, merged);
    logSessionEvent(sessionId, "rotate", "ok", {
      generation: merged.tokenGeneration ?? 0,
    });
    if (this.confirmPersisted) {
      const confirmed = await this.confirmPersisted(current.refreshToken);
      logSessionEvent(sessionId, "confirm", confirmed ? "ok" : "transient");
    }
    return { ok: true, session: merged };
  }

  private async rememberPending(sessionId: string, current: WibiSession): Promise<void> {
    if (!this.store.savePendingRefresh) return;
    try {
      await this.store.savePendingRefresh(
        sessionId,
        refreshRequestId(current.refreshToken),
        current.tokenGeneration ?? 0
      );
      logSessionEvent(sessionId, "pending", "ok", {
        generation: current.tokenGeneration ?? 0,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "persistencia";
      logSessionEvent(sessionId, "pending", "failed");
      throw new Error(`No se pudo guardar la operación de refresh (${message}).`);
    }
  }

  private async invalidate(sessionId: string): Promise<void> {
    await this.store.revokeSession(sessionId);
    logSessionEvent(sessionId, "invalidate", "ok");
  }
}

function isFresh(session: WibiSession): boolean {
  return Date.now() < session.tokenExpiryMs - REFRESH_SKEW_MS;
}

/** El JWT WIBI de la sesión vence (o venció) y la próxima llamada lo va a renovar. */
export function needsWibiRefresh(session: WibiSession): boolean {
  return !isFresh(session);
}

export function mergeRefreshedSession(current: WibiSession, refreshed: WibiSession): WibiSession {
  return {
    ...current,
    ...refreshed,
    scopeMode: refreshed.scopeMode ?? current.scopeMode,
    permisos: refreshed.permisos ?? current.permisos,
    preferredIdComercio: refreshed.preferredIdComercio ?? current.preferredIdComercio,
    defaultCampania: refreshed.defaultCampania ?? current.defaultCampania,
    actor: refreshed.actor ?? current.actor,
  };
}
