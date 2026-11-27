/**
 * Authorization Server OAuth 2.1 para el MCP remoto multi-tenant de WIBI.
 *
 * Clients DCR + access/refresh (+ WibiSession) viven en OAuthTokenStore
 * (memoria o Redis). Auth requests/codes siguen en memoria (TTL corto).
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Response } from "express";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import type { WibiSession } from "../wibiAuth.js";
import { renderLoginPage } from "./loginPage.js";
import type { OAuthTokenStore } from "./oauthStore.js";
import { MemoryOAuthStore } from "./oauthStore.js";
import { logSessionEvent } from "./sessionLog.js";

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SCOPES = ["mcp"];
/** Vida del refresh OAuth (deslizante: se renueva en cada rotación). */
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Tolerancia para reusar un refresh recién rotado. Varias sesiones del mismo
 * conector (p. ej. tareas programadas solapadas) refrescan el mismo token casi
 * a la vez: sin gracia la segunda recibe invalid_grant y el cliente pide login.
 */
export const REFRESH_REUSE_GRACE_MS = 2 * 60 * 1000;
const MAX_ENTRIES = 5_000;

function token(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function hashToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

interface AuthRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource?: string;
  state?: string;
  expiresAt: number;
}

interface StoredAuthCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource?: string;
  session: WibiSession;
  expiresAt: number;
}

export interface CompleteAuthorizationInput {
  authRequestId: string;
  session: WibiSession;
}

export class WibiOAuthProvider implements OAuthServerProvider {
  private readonly authRequests = new Map<string, AuthRequest>();
  private readonly authCodes = new Map<string, StoredAuthCode>();
  private readonly refreshTtlMs: number;
  private readonly store: OAuthTokenStore;

  constructor(
    private readonly accessTokenTtlSeconds: number,
    store?: OAuthTokenStore
  ) {
    this.store = store ?? new MemoryOAuthStore();
    // Refresh OAuth al menos tan largo como el access OAuth (30 días deslizantes).
    this.refreshTtlMs = Math.max(accessTokenTtlSeconds * 1000, REFRESH_TTL_MS);
    setInterval(() => this.cleanup(), 5 * 60 * 1000).unref?.();
  }

  get tokenStore(): OAuthTokenStore {
    return this.store;
  }

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (clientId) => this.store.getClient(clientId),
    registerClient: async (client) => {
      const full: OAuthClientInformationFull = {
        ...client,
        client_id: randomUUID(),
        client_id_issued_at: Math.floor(Date.now() / 1000),
      };
      await this.store.setClient(full);
      return full;
    },
  };

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ): Promise<void> {
    const scopes = (params.scopes ?? DEFAULT_SCOPES).filter((s) => s === "mcp");
    const grantedScopes = scopes.length > 0 ? scopes : DEFAULT_SCOPES;

    const authRequestId = token(24);
    this.enforceCap(this.authRequests);
    this.authRequests.set(authRequestId, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes: grantedScopes,
      resource: params.resource?.href,
      state: params.state,
      expiresAt: Date.now() + AUTH_REQUEST_TTL_MS,
    });

    renderLoginPage(res, {
      clientName: client.client_name ?? client.client_id,
      oauth: {
        auth_request_id: authRequestId,
        client_id: client.client_id,
        redirect_uri: params.redirectUri,
        code_challenge: params.codeChallenge,
        scope: grantedScopes.join(" "),
        state: params.state,
        resource: params.resource?.href,
      },
    });
  }

  /**
   * Completa la autorización usando solo el auth_request_id server-side.
   * Ignora parámetros OAuth reenviados por el formulario para evitar manipulación.
   */
  completeAuthorization(input: CompleteAuthorizationInput): string {
    const req = this.authRequests.get(input.authRequestId);
    this.authRequests.delete(input.authRequestId);
    if (!req || req.expiresAt < Date.now()) {
      throw new Error("Solicitud de autorización inválida o expirada");
    }

    const code = token(24);
    this.enforceCap(this.authCodes);
    this.authCodes.set(code, {
      clientId: req.clientId,
      redirectUri: req.redirectUri,
      codeChallenge: req.codeChallenge,
      scopes: req.scopes,
      resource: req.resource,
      session: input.session,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });

    const url = new URL(req.redirectUri);
    url.searchParams.set("code", code);
    if (req.state) url.searchParams.set("state", req.state);
    return url.href;
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    const entry = this.authCodes.get(authorizationCode);
    if (!entry) throw new InvalidGrantError("Authorization code inválido o expirado");
    return entry.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const entry = this.authCodes.get(authorizationCode);
    if (!entry) throw new InvalidGrantError("Authorization code inválido o expirado");
    this.authCodes.delete(authorizationCode);

    if (entry.expiresAt < Date.now()) throw new InvalidGrantError("Authorization code expirado");
    if (entry.clientId !== client.client_id) throw new InvalidGrantError("El código no pertenece a este cliente");
    if (redirectUri && redirectUri !== entry.redirectUri) {
      throw new InvalidGrantError("redirect_uri no coincide con el de la autorización");
    }

    return this.issueTokens(
      client.client_id,
      entry.scopes,
      entry.session,
      resource?.href ?? entry.resource
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    const key = hashToken(refreshToken);
    const entry = await this.store.getRefresh(key);
    if (!entry) {
      console.error("[wibi-mcp-gateway] refresh token inexistente");
      throw new InvalidGrantError("Refresh token inválido");
    }
    if (entry.expiresAt < Date.now()) {
      await this.store.deleteRefresh(key);
      console.error("[wibi-mcp-gateway] refresh token expirado");
      throw new InvalidGrantError("Refresh token expirado");
    }
    if (entry.clientId !== client.client_id) {
      throw new InvalidGrantError("El refresh token no pertenece a este cliente");
    }

    const canonical = await this.store.getSession(entry.sessionId);
    if (!canonical) {
      throw new InvalidGrantError("Refresh token inválido");
    }

    // Rotación con gracia: el refresh anterior queda vivo REFRESH_REUSE_GRACE_MS
    // (sin extenderse si ya estaba rotado) para que un refresh concurrente
    // de otra sesión del mismo conector no reciba invalid_grant.
    if (entry.rotatedAt === undefined) {
      const now = Date.now();
      const graceUntil = Math.min(entry.expiresAt, now + REFRESH_REUSE_GRACE_MS);
      await this.store.setRefresh(
        key,
        { ...entry, rotatedAt: now, expiresAt: graceUntil },
        Math.max(1, graceUntil - now)
      );
    } else {
      console.error("[wibi-mcp-gateway] refresh reusado dentro de la ventana de gracia");
    }

    const grantedScopes = scopes && scopes.length > 0
      ? scopes.filter((s) => s === "mcp")
      : entry.scopes;
    const finalScopes = grantedScopes.length > 0 ? grantedScopes : DEFAULT_SCOPES;

    return this.issueTokens(
      client.client_id,
      finalScopes,
      canonical,
      resource?.href ?? entry.resource,
      entry.sessionId
    );
  }

  async verifyAccessToken(accessToken: string): Promise<AuthInfo> {
    const key = hashToken(accessToken);
    const entry = await this.store.getAccess(key);
    if (!entry) {
      console.error("[wibi-mcp-gateway] access token inexistente");
      throw new InvalidTokenError("Access token inválido");
    }
    if (entry.expiresAt < Date.now()) {
      await this.store.deleteAccess(key);
      console.error("[wibi-mcp-gateway] access token expirado");
      throw new InvalidTokenError("Access token expirado");
    }
    const session = await this.resolveSession(entry.sessionId, entry.session);
    return {
      token: accessToken,
      clientId: entry.clientId,
      scopes: entry.scopes,
      expiresAt: Math.floor(entry.expiresAt / 1000),
      extra: {
        session,
        sessionId: entry.sessionId,
        idComercio: session.idComercio,
      },
    };
  }

  async revokeToken(
    _client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest
  ): Promise<void> {
    const key = hashToken(request.token);
    await this.store.deleteAccess(key);
    await this.store.deleteRefresh(key);
  }

  async getSession(sessionId: string): Promise<WibiSession | undefined> {
    return this.store.getSession(sessionId);
  }

  /**
   * Persiste la sesión WIBI canónica aunque el access OAuth que creó el transporte
   * ya haya vencido. También refresca las copias embebidas que todavía existan.
   */
  async updateSession(sessionId: string, session: WibiSession): Promise<void> {
    const current = await this.store.getSession(sessionId);
    if (
      current &&
      typeof session.tokenGeneration === "number" &&
      typeof current.tokenGeneration === "number" &&
      session.tokenGeneration < current.tokenGeneration
    ) {
      logSessionEvent(sessionId, "persist", "conflict", {
        generation: session.tokenGeneration,
      });
      return;
    }
    const expiresAt = await this.store.getSessionExpiresAt(sessionId);
    const ttlMs = expiresAt && expiresAt > Date.now()
      ? expiresAt - Date.now()
      : this.refreshTtlMs;
    await this.store.setSession(sessionId, session, ttlMs);
    await this.syncEmbedded(sessionId, session);
    logSessionEvent(sessionId, "persist", "ok");
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.store.revokeSession(sessionId);
    logSessionEvent(sessionId, "invalidate", "store");
  }

  async savePendingRefresh(
    sessionId: string,
    operationId: string,
    generation: number
  ): Promise<void> {
    await this.store.savePendingRefresh(sessionId, operationId, generation);
  }

  private async resolveSession(sessionId: string, fallback?: WibiSession): Promise<WibiSession> {
    const current = await this.store.getSession(sessionId);
    if (current) return current;
    if (!fallback) throw new InvalidTokenError("Access token inválido");
    await this.store.setSession(sessionId, fallback, this.refreshTtlMs);
    logSessionEvent(sessionId, "migrate", "ok");
    return fallback;
  }

  private async syncEmbedded(sessionId: string, session: WibiSession): Promise<void> {
    const accessHashes = await this.store.listSessionAccessHashes(sessionId);
    for (const accessHash of accessHashes) {
      const access = await this.store.getAccess(accessHash);
      if (!access) {
        await this.store.removeSessionAccess(sessionId, accessHash);
        continue;
      }
      await this.store.setAccess(
        accessHash,
        { ...access, session },
        Math.max(1, access.expiresAt - Date.now())
      );
    }

    const refreshHashes = await this.store.listSessionRefreshHashes(sessionId);
    for (const refreshHash of refreshHashes) {
      const refresh = await this.store.getRefresh(refreshHash);
      if (!refresh) {
        await this.store.removeSessionRefresh(sessionId, refreshHash);
        continue;
      }
      await this.store.setRefresh(
        refreshHash,
        { ...refresh, session },
        Math.max(1, refresh.expiresAt - Date.now())
      );
    }
  }

  private async issueTokens(
    clientId: string,
    scopes: string[],
    session: WibiSession,
    resource?: string,
    existingSessionId?: string
  ): Promise<OAuthTokens> {
    const accessToken = token(32);
    const refreshToken = token(32);
    const sessionId = existingSessionId ?? randomUUID();
    const accessExpiresAt = Date.now() + this.accessTokenTtlSeconds * 1000;
    const refreshExpiresAt = Date.now() + this.refreshTtlMs;
    const accessTtlMs = this.accessTokenTtlSeconds * 1000;

    if (existingSessionId) {
      const extended = await this.store.touchSession(existingSessionId, this.refreshTtlMs);
      if (!extended) throw new InvalidGrantError("Refresh token inválido");
    } else {
      await this.store.setSession(sessionId, session, this.refreshTtlMs);
    }
    await this.store.setAccess(
      hashToken(accessToken),
      {
        clientId,
        scopes,
        resource,
        session,
        expiresAt: accessExpiresAt,
        sessionId,
      },
      accessTtlMs
    );
    await this.store.setRefresh(
      hashToken(refreshToken),
      {
        clientId,
        scopes,
        resource,
        session,
        expiresAt: refreshExpiresAt,
        sessionId,
      },
      this.refreshTtlMs
    );

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: this.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private enforceCap<K, V>(map: Map<K, V>): void {
    if (map.size < MAX_ENTRIES) return;
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [k, v] of this.authRequests) {
      if (v.expiresAt < now) this.authRequests.delete(k);
    }
    for (const [k, v] of this.authCodes) {
      if (v.expiresAt < now) this.authCodes.delete(k);
    }
  }
}

/** Alias de compatibilidad con el nombre anterior. */
export { WibiOAuthProvider as InMemoryOAuthProvider };
