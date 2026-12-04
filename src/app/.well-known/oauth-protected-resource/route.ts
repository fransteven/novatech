import {
  generateProtectedResourceMetadata,
  metadataCorsOptionsRequestHandler,
} from "mcp-handler";
import { AUTH_BASE_URL, MCP_RESOURCE_URL } from "@/lib/auth";
import { BRAND } from "@/config/brand";

export const runtime = "nodejs";

const corsOptions = metadataCorsOptionsRequestHandler();

export async function GET() {
  const origin = AUTH_BASE_URL.replace(/\/+$/, "");
  // Debe coincidir byte-a-byte con el `issuer` publicado por Better Auth oauthProvider (`<origin>/api/auth`).
  const authServerIssuer = `${origin}/api/auth`;
  const metadata = generateProtectedResourceMetadata({
    authServerUrls: [authServerIssuer],
    resourceUrl: MCP_RESOURCE_URL,
    additionalMetadata: {
      resource_name: `${BRAND.name} MCP Server`,
      scopes_supported: ["mcp:read", "mcp:write"],
      bearer_methods_supported: ["header"],
    },
  });

  return Response.json(metadata, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
    },
  });
}

export async function OPTIONS() {
  return corsOptions();
}
