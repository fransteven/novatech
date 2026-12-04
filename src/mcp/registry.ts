import type { z } from "zod";
import type { McpActor, McpPermission } from "./actor";
import { actorHasPermission } from "./actor";
import { McpDomainError, sanitizeMcpError } from "./errors";
import { redactSensitiveInput } from "./sanitize";
import { recordAgentActivity } from "@/services/agent-service";

export type McpToolCategory = "read" | "prepare" | "draft";

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolExecutionResult {
  data: Record<string, unknown>;
  summary?: string;
  activityStatus?: "ok" | "blocked" | "needs_info";
  draftId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
}

export interface McpToolDefinition<
  TSchema extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>,
> {
  name: string;
  title: string;
  description: string;
  category: McpToolCategory;
  permission: McpPermission;
  annotations: McpToolAnnotations;
  inputSchema: TSchema;
  handler: (
    args: z.infer<TSchema>,
    ctx: { actor: McpActor; channel: "mcp" | "openapi" },
  ) => Promise<McpToolExecutionResult>;
}

// ── Rate limit en memoria por actor+cliente (protección adicional) ──
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_READ = 120;
const RATE_MAX_WRITE = 40;

interface RateBucket {
  count: number;
  resetAt: number;
}

const rateBuckets = new Map<string, RateBucket>();

export function checkToolRateLimit(
  actor: McpActor,
  permission: McpPermission,
  nowMs = Date.now(),
): { allowed: boolean; retryAfterSeconds: number } {
  const limit = permission === "write" ? RATE_MAX_WRITE : RATE_MAX_READ;
  const key = `${actor.userId}:${actor.clientId}:${permission}`;
  const current = rateBuckets.get(key);

  if (!current || current.resetAt <= nowMs) {
    rateBuckets.set(key, { count: 1, resetAt: nowMs + RATE_WINDOW_MS });
    return { allowed: true, retryAfterSeconds: 0 };
  }

  if (current.count >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - nowMs) / 1000)),
    };
  }

  current.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

// ── Métricas por tool en memoria ────────────────────────────────────
export interface ToolMetricSnapshot {
  toolName: string;
  calls: number;
  ok: number;
  blocked: number;
  needsInfo: number;
  errors: number;
  avgDurationMs: number;
}

const toolMetrics = new Map<
  string,
  { calls: number; ok: number; blocked: number; needsInfo: number; errors: number; totalDurationMs: number }
>();

function bumpToolMetric(
  toolName: string,
  status: "ok" | "blocked" | "needs_info" | "error",
  durationMs: number,
) {
  const m = toolMetrics.get(toolName) ?? {
    calls: 0,
    ok: 0,
    blocked: 0,
    needsInfo: 0,
    errors: 0,
    totalDurationMs: 0,
  };
  m.calls += 1;
  m.totalDurationMs += durationMs;
  if (status === "ok") m.ok += 1;
  else if (status === "blocked") m.blocked += 1;
  else if (status === "needs_info") m.needsInfo += 1;
  else m.errors += 1;
  toolMetrics.set(toolName, m);
}

export function getToolMetricsSnapshot(): ToolMetricSnapshot[] {
  return Array.from(toolMetrics.entries()).map(([toolName, m]) => ({
    toolName,
    calls: m.calls,
    ok: m.ok,
    blocked: m.blocked,
    needsInfo: m.needsInfo,
    errors: m.errors,
    avgDurationMs: m.calls > 0 ? Math.round(m.totalDurationMs / m.calls) : 0,
  }));
}

// ── Registro único de herramientas ──────────────────────────────────
const registeredTools: McpToolDefinition[] = [];
const toolsByName = new Map<string, McpToolDefinition>();

export function registerMcpTool<TSchema extends z.ZodObject<z.ZodRawShape>>(
  def: McpToolDefinition<TSchema>,
): McpToolDefinition<TSchema> {
  const generic = def as unknown as McpToolDefinition;
  const existingIdx = registeredTools.findIndex((t) => t.name === def.name);
  if (existingIdx >= 0) {
    registeredTools[existingIdx] = generic;
  } else {
    registeredTools.push(generic);
  }
  toolsByName.set(def.name, generic);
  return def;
}

export function getRegisteredTools(): readonly McpToolDefinition[] {
  return registeredTools;
}

export function getRegisteredTool(name: string): McpToolDefinition | undefined {
  return toolsByName.get(name);
}

/**
 * Ejecuta una herramienta del registro aplicando:
 * 1. Verificación de permisos (`read` vs `write`)
 * 2. Rate limiting por actor+cliente
 * 3. Validación de esquema Zod
 * 4. Registro en `agent_activity` con inputs redactados + métricas
 * 5. Sanitización de errores
 */
export async function executeRegisteredTool(
  toolName: string,
  rawArgs: unknown,
  actor: McpActor,
  channel: "mcp" | "openapi" = "mcp",
): Promise<{
  isError: boolean;
  payload: Record<string, unknown>;
}> {
  const start = Date.now();
  const tool = toolsByName.get(toolName);
  const redactedInput = redactSensitiveInput(rawArgs);

  if (!tool) {
    return {
      isError: true,
      payload: {
        error: { code: "UNKNOWN_TOOL", message: `Herramienta desconocida: ${toolName}` },
      },
    };
  }

  try {
    if (!actorHasPermission(actor, tool.permission)) {
      throw new McpDomainError(
        `Tu credencial solo tiene permisos [${actor.permissions.join(", ")}] y esta herramienta requiere "${tool.permission}".`,
        "FORBIDDEN_SCOPE",
      );
    }

    const rate = checkToolRateLimit(actor, tool.permission);
    if (!rate.allowed) {
      throw new McpDomainError(
        `Límite de solicitudes alcanzado. Reintenta en ${rate.retryAfterSeconds}s.`,
        "RATE_LIMITED",
      );
    }

    const parsed = tool.inputSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      throw new McpDomainError(
        `Argumentos inválidos: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        "VALIDATION_ERROR",
      );
    }

    const result = await tool.handler(parsed.data, { actor, channel });
    const durationMs = Date.now() - start;
    const status = result.activityStatus ?? "ok";

    bumpToolMetric(toolName, status, durationMs);
    await recordAgentActivity({
      actorUserId: actor.userId,
      actorName: actor.name,
      clientId: actor.clientId,
      clientName: actor.clientName,
      channel,
      toolName,
      status,
      durationMs,
      inputRedacted: redactedInput,
      outputSummary: result.summary ?? null,
      draftId: result.draftId ?? null,
      entityType: result.entityType ?? null,
      entityId: result.entityId ?? null,
    }).catch((err) => {
      console.error("[mcp] failed to record agent_activity:", err);
    });

    return {
      isError: false,
      payload: result.data,
    };
  } catch (error) {
    const durationMs = Date.now() - start;
    const clean = sanitizeMcpError(error);
    bumpToolMetric(toolName, "error", durationMs);

    await recordAgentActivity({
      actorUserId: actor.userId,
      actorName: actor.name,
      clientId: actor.clientId,
      clientName: actor.clientName,
      channel,
      toolName,
      status: "error",
      durationMs,
      inputRedacted: redactedInput,
      errorMessage: clean.message,
    }).catch(() => {});

    return {
      isError: true,
      payload: { error: clean },
    };
  }
}
