import { verifyMcpToken, extractActorFromAuthInfo } from "@/mcp/auth";
import { executeRegisteredTool } from "@/mcp/registry";
import { ensureAllMcpToolsRegistered } from "@/mcp/server";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(
  request: Request,
  context: { params: Promise<{ tool: string }> },
) {
  ensureAllMcpToolsRegistered();

  const authHeader = request.headers.get("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : undefined;

  const authInfo = await verifyMcpToken(request, bearer);
  const actor = extractActorFromAuthInfo(authInfo);
  if (!actor) {
    return Response.json(
      { error: { code: "UNAUTHORIZED", message: "Credencial inválida o rol no administrador." } },
      { status: 401 },
    );
  }

  const { tool } = await context.params;
  const body = await request.json().catch(() => ({}));
  const outcome = await executeRegisteredTool(tool, body, actor, "openapi");

  return Response.json(outcome.payload, {
    status: outcome.isError ? 422 : 200,
  });
}
