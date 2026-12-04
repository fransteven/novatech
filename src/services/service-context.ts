import { db } from "@/db";

export type DbClient = typeof db;
export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type DbExecutor = DbClient | DbTx;

export type AuditChannel = "ui" | "mcp" | "api";

export interface ServiceActor {
  userId: string;
  name?: string;
  role?: string;
  channel?: AuditChannel;
  clientId?: string;
  draftId?: string;
}

export interface ServiceContext {
  /** Transacción padre (si existe, `runInTx` crea un SAVEPOINT). */
  tx?: DbTx;
  /** Actor autenticado (sesión UI o actor MCP/API). */
  actor?: ServiceActor;
  /** Fecha/hora real de negocio del evento (para registros retroactivos). */
  occurredAt?: Date;
  /** Llave de idempotencia del intento (ej. `draftId`). */
  idempotencyKey?: string;
}

/**
 * Ejecuta `fn` dentro de una transacción. Si `ctx.tx` ya existe, usa
 * `ctx.tx.transaction(...)` (SAVEPOINT en PostgreSQL / neon-serverless)
 * para preservar atomicidad sin abrir una conexión aparte.
 */
export async function runInTx<T>(
  ctx: ServiceContext | undefined,
  fn: (tx: DbTx) => Promise<T>,
): Promise<T> {
  const executor = ctx?.tx ?? db;
  return await executor.transaction(fn);
}

/** Devuelve el ejecutor activo (`ctx.tx` si está en transacción, o `db`). */
export function getExecutor(ctx?: ServiceContext): DbExecutor {
  return ctx?.tx ?? db;
}

/** Resuelve la fecha efectiva del evento: explícita → ctx.occurredAt → ahora. */
export function resolveOccurredAt(
  explicit?: Date | null,
  ctx?: ServiceContext,
): Date {
  return explicit ?? ctx?.occurredAt ?? new Date();
}
