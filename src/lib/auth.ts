import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { apiKey } from "@better-auth/api-key";
import { oauthProvider } from "@better-auth/oauth-provider";
import { db } from "@/db";
import * as schema from "@/db/schema";
import { BRAND } from "@/config/brand";

const isProdRuntime =
  process.env.NODE_ENV === "production" &&
  process.env.NEXT_PHASE !== "phase-production-build";

const authSecret = process.env.BETTER_AUTH_SECRET;
if (isProdRuntime && !authSecret) {
  throw new Error(
    "BETTER_AUTH_SECRET es obligatorio en producción y no puede usar un fallback.",
  );
}

export const AUTH_BASE_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3000";

export const MCP_RESOURCE_URL = `${AUTH_BASE_URL.replace(/\/+$/, "")}/api/mcp`;

export const MCP_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "mcp:read",
  "mcp:write",
] as const;

/**
 * Allowlist de hosts permitidos para redirect_uri de clientes OAuth MCP
 * (ChatGPT, Claude.ai/Desktop, Gemini, MCP Inspector, clientes locales).
 *
 * Gemini registra sus callbacks en los hosts `oauth-redirect*.googleusercontent.com`
 * de Google. Se listan EXACTOS: `*.googleusercontent.com` también sirve
 * contenido arbitrario de usuarios y no debe recibir códigos de autorización.
 */
const ALLOWED_OAUTH_REDIRECT_HOSTS = new Set([
  "chatgpt.com",
  "chat.openai.com",
  "platform.openai.com",
  "claude.ai",
  "console.anthropic.com",
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
  "localhost",
  "127.0.0.1",
  "[::1]",
]);

export function isAllowedOAuthRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.hash) return false;
    if (parsed.protocol === "http:") {
      return (
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]"
      );
    }
    if (parsed.protocol === "https:") {
      if (ALLOWED_OAUTH_REDIRECT_HOSTS.has(parsed.hostname)) return true;
      // Permitir subdominios oficiales de OpenAI / Anthropic y el propio dominio
      if (
        parsed.hostname.endsWith(".openai.com") ||
        parsed.hostname.endsWith(".chatgpt.com") ||
        parsed.hostname.endsWith(".claude.ai") ||
        parsed.hostname.endsWith(".anthropic.com")
      ) {
        return true;
      }
      try {
        const ownHost = new URL(AUTH_BASE_URL).hostname;
        if (parsed.hostname === ownHost) return true;
      } catch {
        // ignore invalid AUTH_BASE_URL
      }
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

export const auth = betterAuth({
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: {
      ...schema,
    },
  }),
  emailAndPassword: {
    enabled: true,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days in seconds
    updateAge: 60 * 60 * 24, // Update session every 24 hours
  },
  user: {
    additionalFields: {
      role: {
        type: "string",
        defaultValue: "user",
        required: false,
      },
    },
  },
  plugins: [
    apiKey({
      defaultPrefix: `${BRAND.slug}_`,
      enableMetadata: true,
      rateLimit: {
        enabled: true,
        timeWindow: 60 * 1000, // 1 minuto
        maxRequests: 120, // 120 req/min (evita el default de 10/día)
      },
    }),
    oauthProvider({
      loginPage: "/sign-in",
      consentPage: "/oauth/consent",
      disableJwtPlugin: true,
      storeTokens: "hashed",
      scopes: [...MCP_SCOPES],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationRequirePKCE: true,
      clientRegistrationDefaultApplicationType: "infer",
      clientRegistrationDefaultScopes: ["openid", "profile", "email", "offline_access", "mcp:read"],
      clientRegistrationAllowedScopes: ["mcp:read", "mcp:write"],
      enforcePerClientResources: false,
      ...(process.env.DATABASE_URL && process.env.NODE_ENV !== "test"
        ? {
            resources: [
              {
                identifier: MCP_RESOURCE_URL,
                name: `${BRAND.name} MCP Server`,
                allowedScopes: ["mcp:read", "mcp:write"],
              },
            ],
          }
        : {}),
      accessTokenExpiresIn: 60 * 60, // 1 hora
      refreshTokenExpiresIn: 60 * 60 * 24 * 30, // 30 días
      validateRedirectUri: (uri, registeredUris, defaultResult) => {
        if (!isAllowedOAuthRedirectUri(uri)) return false;
        return defaultResult || registeredUris.includes(uri);
      },
      allowInsecureRedirectUri: (url) =>
        url.hostname === "localhost" ||
        url.hostname === "127.0.0.1" ||
        url.hostname === "[::1]",
    }),
  ],
  secret: authSecret || "fallback-secret-key-for-development",
  baseURL: AUTH_BASE_URL,
});
