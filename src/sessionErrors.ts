/** La sesión WIBI no se puede renovar. El HTTP debe responder 401 invalid_token. */
export class WibiSessionExpiredError extends Error {
  readonly oauthError = "invalid_token" as const;

  constructor(
    message = "Sesión WIBI inválida o expirada. Volvé a conectar el conector."
  ) {
    super(message);
    this.name = "WibiSessionExpiredError";
  }
}

export function isWibiSessionExpired(error: unknown): boolean {
  return (
    error instanceof WibiSessionExpiredError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: string }).name === "WibiSessionExpiredError")
  );
}

export type RefreshErrorCode =
  | "refresh_rejected"
  | "refresh_conflict"
  | "refresh_unavailable"
  | "rate_limited"
  | "refresh_not_found";

export function isDefinitiveRefresh(result: {
  errorCode?: string;
  definitive?: boolean;
  transient?: boolean;
  message: string;
}): boolean {
  if (result.errorCode === "refresh_rejected") return true;
  if (
    result.errorCode === "refresh_conflict" ||
    result.errorCode === "rate_limited" ||
    result.errorCode === "refresh_unavailable" ||
    result.errorCode === "refresh_not_found"
  ) {
    return false;
  }
  if (result.transient) return false;
  if (result.definitive === true) return true;
  return isInvalidRefreshMessage(result.message);
}

/** Rechazo definitivo de /auth/refresh cuando la API vieja no manda error_code. */
export function isInvalidRefreshMessage(message: string): boolean {
  return /refresh token inv[aá]lido|refresh token expirado|inv[aá]lido o expirado/i.test(message);
}
