import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { metadataCorsOptionsRequestHandler } from "mcp-handler";
import { auth } from "@/lib/auth";

export const runtime = "nodejs";

const handler = oauthProviderAuthServerMetadata(auth);
const corsOptions = metadataCorsOptionsRequestHandler();

export async function GET(request: Request) {
  const res = await handler(request);
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Cache-Control", "public, max-age=300");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export async function OPTIONS() {
  return corsOptions();
}
