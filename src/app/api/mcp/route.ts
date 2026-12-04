import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { BRAND } from "@/config/brand";
import { MCP_RESOURCE_URL } from "@/lib/auth";
import { verifyMcpToken } from "@/mcp/auth";
import {
  buildMcpServerInstructions,
  initializeMcpServer,
} from "@/mcp/server";

export const runtime = "nodejs";
export const maxDuration = 60;

const baseHandler = createMcpHandler(
  (server) => {
    initializeMcpServer(server);
  },
  {
    serverInfo: {
      name: `${BRAND.slug}-mcp`,
      version: "1.0.0",
    },
    instructions: buildMcpServerInstructions(),
    capabilities: {
      tools: {},
      resources: {},
      prompts: {},
    },
  },
);

const authedHandler = withMcpAuth(baseHandler, verifyMcpToken, {
  required: true,
  requiredScopes: ["mcp:read"],
  resourceMetadataPath: "/.well-known/oauth-protected-resource/api/mcp",
  // mcp-handler builds the 401 challenge's resource_metadata as
  // `${resourceUrl}${resourceMetadataPath}`, so it needs the bare origin here.
  // The RFC 9728 `resource` identifier (`<origin>/api/mcp`) is published by
  // the metadata route itself.
  resourceUrl: new URL(MCP_RESOURCE_URL).origin,
});

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
  );
  headers.set(
    "Access-Control-Expose-Headers",
    "WWW-Authenticate, Mcp-Session-Id",
  );
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export async function GET(request: Request) {
  return withCors(await authedHandler(request));
}

export async function POST(request: Request) {
  return withCors(await authedHandler(request));
}

export async function DELETE(request: Request) {
  return withCors(await authedHandler(request));
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
      "Access-Control-Max-Age": "86400",
    },
  });
}
