/**
 * Helpers puros para el flujo de autorización OAuth 2.1 de agentes MCP
 * (`/sign-in` → `/oauth/consent` → redirect al cliente).
 */

export const MCP_READ_SCOPE = "mcp:read";
export const MCP_WRITE_SCOPE = "mcp:write";

type SearchParamsRecord = Record<string, string | string[] | undefined>;

function hasParam(params: SearchParamsRecord, key: string): boolean {
  const value = params[key];
  return Array.isArray(value) ? value.some(Boolean) : Boolean(value);
}

/**
 * true cuando la página fue abierta por Better Auth `oauthProvider` en medio
 * de una autorización (query firmada con `sig`, o al menos `client_id`).
 * En ese caso no se debe redirigir al dashboard aunque haya sesión: el flujo
 * tiene que continuar hasta el consentimiento.
 */
export function isOAuthAuthorizationRequest(params: SearchParamsRecord): boolean {
  return hasParam(params, "sig") || hasParam(params, "client_id");
}

export function parseScopeParam(raw: string | null | undefined): string[] {
  return Array.from(new Set((raw ?? "").split(/\s+/).filter(Boolean)));
}

export interface ConsentScopeOptions {
  /** Se puede otorgar solo lectura con lo que pidió el cliente. */
  canGrantReadOnly: boolean;
  /** El cliente pidió `mcp:write`, así que se puede ofrecer lectura y escritura. */
  canGrantWrite: boolean;
}

/**
 * Qué niveles de acceso se pueden ofrecer. Debe reflejar `verifyMcpToken`:
 * `mcp:read` u `openid` dan lectura, y `mcp:write` da lectura + escritura.
 */
export function getConsentScopeOptions(requested: string[]): ConsentScopeOptions {
  return {
    canGrantReadOnly:
      requested.includes(MCP_READ_SCOPE) || requested.includes("openid"),
    canGrantWrite: requested.includes(MCP_WRITE_SCOPE),
  };
}

/**
 * Scopes a enviar a `/oauth2/consent`. Siempre es un subconjunto de lo
 * solicitado: Better Auth rechaza cualquier scope que no estuviera en la
 * solicitud original ("Scope not originally requested").
 */
export function computeGrantedScopes(
  requested: string[],
  grantWrite: boolean,
): string[] {
  const { canGrantReadOnly, canGrantWrite } = getConsentScopeOptions(requested);
  const keepWrite = canGrantWrite && (grantWrite || !canGrantReadOnly);
  return requested.filter((scope) => scope !== MCP_WRITE_SCOPE || keepWrite);
}

/** Host al que el cliente será redirigido (p. ej. `chatgpt.com`). */
export function getRedirectHost(redirectUri: string | null | undefined): string | null {
  if (!redirectUri) return null;
  try {
    return new URL(redirectUri).host;
  } catch {
    return null;
  }
}

export interface ConsentErrorLike {
  status?: number;
  message?: string;
  code?: string;
  error?: string;
  error_description?: string;
}

/** Mensaje en español y accionable para los errores del endpoint de consentimiento. */
export function describeConsentError(error: ConsentErrorLike | null | undefined): string {
  const text = [error?.error, error?.code, error?.message, error?.error_description]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (text.includes("invalid_signature") || text.includes("missing oauth query")) {
    return "La solicitud de autorización expiró o fue modificada. Vuelve al agente (ChatGPT, Claude, Gemini…) y conéctalo de nuevo.";
  }
  if (text.includes("not originally requested")) {
    return "El agente no solicitó ese nivel de permiso. Vuelve a conectarlo desde el agente.";
  }
  if (error?.status === 401) {
    return "Tu sesión expiró. Inicia sesión de nuevo y vuelve a conectar el agente.";
  }
  return (
    error?.error_description ||
    error?.message ||
    "No se pudo procesar la autorización. Vuelve a conectar el agente."
  );
}
