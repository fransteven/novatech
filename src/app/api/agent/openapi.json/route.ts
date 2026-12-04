import { buildAgentOpenApiSpec } from "@/mcp/openapi";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const spec = buildAgentOpenApiSpec(url.origin);
  return Response.json(spec, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
    },
  });
}
