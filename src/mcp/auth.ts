import type { AuthInfo } from "@modelcontextprotocol/server";
import { BRAND } from "@/config/brand";
import { auth } from "@/lib/auth";
import {
  getUserById,
  lookupOAuthAccessToken,
} from "@/services/agent-service";
import type { McpActor, McpPermission } from "./actor";

export const API_KEY_PREFIX = `${BRAND.slug}_`;

/**
 * Scopes que el 401 anuncia en `WWW-Authenticate`. Los clientes MCP (ChatGPT,
 * Claude) solicitan exactamente este `scope` al autorizar (MCP spec, scope
 * selection), así que anunciar `mcp:write` es lo que permite que el socio
 * elija "Lectura y escritura" en `/oauth/consent`. El acceso mínimo exigido
 * sigue siendo `mcp:read` (lo garantiza `verifyMcpToken`).
 */
export const MCP_ADVERTISED_SCOPES = ["mcp:read", "mcp:write"] as const;

const SCOPE_PARAM = /(^Bearer\s+(?:.*?,\s*)?)scope="[^"]*"/i;

/**
 * Pone `scope="<scopes>"` en un challenge Bearer (RFC 6750 §3), reemplazando el
 * existente o añadiéndolo al final. Devuelve el header sin cambios si no es Bearer.
 */
export function withAdvertisedScopes(
  header: string | null,
  scopes: readonly string[] = MCP_ADVERTISED_SCOPES,
): string | null {
  if (!header || !/^Bearer\b/i.test(header) || scopes.length === 0) return header;
  const param = `scope="${scopes.join(" ")}"`;
  if (SCOPE_PARAM.test(header)) {
    return header.replace(SCOPE_PARAM, (_match, prefix: string) => `${prefix}${param}`);
  }
  return `${header}, ${param}`;
}

export interface VerifyTokenDeps {
  verifyApiKey: (rawKey: string) => Promise<{
    valid: boolean;
    key?: {
      id: string;
      name?: string | null;
      referenceId?: string;
      userId?: string;
      enabled?: boolean | null;
      expiresAt?: Date | string | null;
      metadata?: Record<string, unknown> | string | null;
    } | null;
  }>;
  lookupOAuthToken: typeof lookupOAuthAccessToken;
  getUserById: typeof getUserById;
  now?: () => Date;
}

const defaultDeps: VerifyTokenDeps = {
  verifyApiKey: async (rawKey: string) => {
    const res = await auth.api.verifyApiKey({
      body: { key: rawKey },
    });
    return {
      valid: Boolean(res?.valid),
      key: res?.key
        ? {
            id: res.key.id,
            name: res.key.name,
            referenceId: (res.key as { referenceId?: string }).referenceId,
            userId: (res.key as { userId?: string }).userId,
            enabled: res.key.enabled,
            expiresAt: res.key.expiresAt,
            metadata: res.key.metadata as Record<string, unknown> | string | null,
          }
        : null,
    };
  },
  lookupOAuthToken: lookupOAuthAccessToken,
  getUserById,
  now: () => new Date(),
};

function parseApiKeyMetadata(
  raw: Record<string, unknown> | string | null | undefined,
): { clientName?: string; permission?: string } {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as { clientName?: string; permission?: string };
    } catch {
      return {};
    }
  }
  return raw as { clientName?: string; permission?: string };
}

function buildAuthInfo(
  bearerToken: string,
  actor: McpActor,
  expiresAtDate?: Date | null,
): AuthInfo {
  const scopes = actor.permissions.map((p) => `mcp:${p}`);
  return {
    token: bearerToken,
    clientId: actor.clientId,
    scopes,
    ...(expiresAtDate
      ? { expiresAt: Math.floor(expiresAtDate.getTime() / 1000) }
      : {}),
    extra: {
      actor,
    },
  };
}

/**
 * Verificador único de credenciales MCP (API Key `${BRAND.slug}_*` u OAuth 2.1).
 * Rechaza cualquier usuario cuyo rol no sea `admin`, tokens vencidos, revocados o
 * clientes deshabilitados.
 */
export async function verifyMcpTokenWithDeps(
  bearerToken: string | undefined,
  deps: VerifyTokenDeps = defaultDeps,
): Promise<AuthInfo | undefined> {
  const token = bearerToken?.trim();
  if (!token) return undefined;

  const now = (deps.now ?? (() => new Date()))();

  // 1. Camino API Key: prefijo `${BRAND.slug}_`
  if (token.startsWith(API_KEY_PREFIX)) {
    try {
      const verified = await deps.verifyApiKey(token);
      if (!verified.valid || !verified.key) return undefined;
      if (verified.key.enabled === false) return undefined;

      const expiresAt = verified.key.expiresAt
        ? new Date(verified.key.expiresAt)
        : null;
      if (expiresAt && expiresAt.getTime() <= now.getTime()) {
        return undefined;
      }

      const ownerId = verified.key.referenceId ?? verified.key.userId;
      if (!ownerId) return undefined;

      const userRow = await deps.getUserById(ownerId);
      if (!userRow || userRow.role !== "admin") return undefined;

      const meta = parseApiKeyMetadata(verified.key.metadata);
      const permissions: McpPermission[] =
        meta.permission === "write" ? ["read", "write"] : ["read"];

      const actor: McpActor = {
        userId: userRow.id,
        name: userRow.name,
        role: "admin",
        clientId: `apikey:${verified.key.id}`,
        clientName: meta.clientName || verified.key.name || "API Key",
        permissions,
        authMethod: "api_key",
      };

      return buildAuthInfo(token, actor, expiresAt);
    } catch {
      return undefined;
    }
  }

  // 2. Camino OAuth 2.1 (token opaco hasheado en `oauth_access_token`)
  try {
    const row = await deps.lookupOAuthToken(token);
    if (!row) return undefined;
    if (row.revoked) return undefined;
    if (row.clientDisabled) return undefined;
    if (!row.expiresAt || new Date(row.expiresAt).getTime() <= now.getTime()) {
      return undefined;
    }
    if (!row.userId || row.userRole !== "admin") return undefined;

    const scopes = row.scopes ?? [];
    const permissions: McpPermission[] = [];
    if (scopes.includes("mcp:read") || scopes.includes("mcp:write")) {
      permissions.push("read");
    }
    if (scopes.includes("mcp:write")) {
      permissions.push("write");
    }
    // Si el cliente OAuth no especificó scopes mcp:*, otorgar lectura mínima si hay openid
    if (permissions.length === 0 && scopes.includes("openid")) {
      permissions.push("read");
    }
    if (permissions.length === 0) return undefined;

    const actor: McpActor = {
      userId: row.userId,
      name: row.userName ?? "Admin",
      role: "admin",
      clientId: row.clientId,
      clientName: row.clientName || row.clientId,
      permissions,
      authMethod: "oauth",
    };

    return buildAuthInfo(token, actor, new Date(row.expiresAt));
  } catch {
    return undefined;
  }
}

export async function verifyMcpToken(
  _req: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> {
  return verifyMcpTokenWithDeps(bearerToken, defaultDeps);
}

export function extractActorFromAuthInfo(
  authInfo?: AuthInfo,
): McpActor | null {
  const actor = authInfo?.extra?.actor as McpActor | undefined;
  if (!actor || actor.role !== "admin") return null;
  return actor;
}
