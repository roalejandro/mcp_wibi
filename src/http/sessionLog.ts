/** Log de sesión sin JWT, refresh tokens ni hashes completos. */
export function logSessionEvent(
  sessionId: string | undefined,
  event: string,
  result: string,
  extra?: Record<string, string | number>
): void {
  const label = sessionId ? sessionId.slice(0, 8) : "none";
  const fields = extra
    ? " " + Object.entries(extra).map(([key, value]) => `${key}=${value}`).join(" ")
    : "";
  console.error(`[wibi-mcp-gateway] session=${label} event=${event} result=${result}${fields}`);
}
