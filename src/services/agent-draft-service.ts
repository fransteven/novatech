import { createHash } from "crypto";
import { db } from "@/db";
import { agentDrafts, payerAliases } from "@/db/schema";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { DbTx, ServiceContext } from "./service-context";
import { recordAudit } from "./audit-service";
import { getAgentPolicies } from "./policy-service";
import { normalizeSearchText, tokenizeSearchQuery } from "@/lib/search-sql";
import { bogotaDateKey, bogotaDayDiff } from "@/lib/credit/daily-board";
import { revalidateDomains, type RevalidateDomain } from "@/lib/revalidate-paths";
import type { McpActor } from "@/mcp/actor";

export type DraftKind =
  | "incoming_payment"
  | "outgoing_payment"
  | "purchase"
  | "sale"
  | "layaway"
  | "expense"
  | "cash_transfer"
  | "purchase_and_sell";

export type DraftStatus =
  | "needs_info"
  | "ready"
  | "committing"
  | "committed"
  | "failed"
  | "cancelled"
  | "expired"
  | "stale";

export interface RuleCheckItem {
  rule: string;
  result: "pass" | "fail" | "warn" | "info";
  detail: string;
}

export interface DraftMissingItem {
  field: string;
  question: string;
  options?: string[];
}

export interface DraftExpectedSummary {
  amountCOP: number;
  counterpartyName: string;
  accountName: string | null;
  occurredAt: string; // YYYY-MM-DD (Bogotá)
}

export interface DraftPreview {
  summary: string;
  effects: string[];
  occurredAtHuman: string;
}

export interface PrepareDraftResponse {
  status: "needs_info" | "ready" | "blocked";
  draftId: string | null;
  kind: DraftKind;
  missing: DraftMissingItem[];
  resolved: Record<string, unknown>;
  preview: DraftPreview | null;
  checks: RuleCheckItem[];
  requiresUserConfirmation: boolean;
  reasons: string[];
  expectedSummary?: DraftExpectedSummary;
  expiresAt?: string;
}

export interface ModelExpectedInput {
  amountCOP: number;
  counterpartyName: string;
  accountName?: string;
  occurredAt: string;
}

export interface ExpectationDiff {
  field: "amountCOP" | "counterpartyName" | "accountName" | "occurredAt";
  draftValue: string | number | null;
  providedValue: string | number | null;
}

export interface DraftCommitResult {
  entityType: string;
  entityId: string;
  receipt: string;
  auditAction: string;
  auditChanges: Record<string, { old: unknown; new: unknown }>;
  revalidate: RevalidateDomain[];
  learnedPayerAlias?: {
    rawName: string;
    customerId: string;
    phone?: string | null;
  };
}

export interface DraftCommitExecutor {
  /**
   * Re-computa el fingerprint del objetivo y re-evalúa reglas bloqueantes [B]
   * dentro de la misma transacción del commit.
   */
  verifyBeforeCommit: (
    tx: DbTx,
    draft: typeof agentDrafts.$inferSelect,
  ) => Promise<
    | { ok: true }
    | { ok: false; stale: true; reason: string }
    | { ok: false; stale: false; ruleId?: string; reason: string }
  >;
  execute: (
    tx: DbTx,
    draft: typeof agentDrafts.$inferSelect,
    ctx: ServiceContext,
  ) => Promise<DraftCommitResult>;
}

const READY_TTL_MS = 30 * 60 * 1000; // 30 minutos
const NEEDS_INFO_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas

const commitExecutors = new Map<DraftKind, DraftCommitExecutor>();

export function registerDraftCommitExecutor(
  kind: DraftKind,
  executor: DraftCommitExecutor,
): void {
  commitExecutors.set(kind, executor);
}

/** Calcula un fingerprint SHA-256 determinístico del estado del objetivo. */
export function computeTargetFingerprint(snapshot: unknown): string {
  const canonical = stableStringify(snapshot);
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 32);
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return JSON.stringify(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

function namesMatchLoosely(expected: string, provided: string): boolean {
  const normA = normalizeSearchText(expected);
  const normB = normalizeSearchText(provided);
  if (!normA || !normB) return false;
  if (normA === normB || normA.includes(normB) || normB.includes(normA)) {
    return true;
  }
  const tokensA = tokenizeSearchQuery(expected);
  const tokensB = tokenizeSearchQuery(provided);
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  // Todos los tokens de la cadena más corta deben existir en la más larga
  const [shorter, longer] =
    tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];
  return shorter.every((t) =>
    longer.some((l) => l === t || l.startsWith(t) || t.startsWith(l)),
  );
}

/**
 * Verificación del modelo (§3.2): compara el objeto `expected` (extraído por el
 * modelo releyendo la evidencia original) contra `expectedSummary` del borrador.
 */
export function verifyModelExpectations(
  draftExpected: DraftExpectedSummary,
  provided: ModelExpectedInput,
): { ok: true; diffs: [] } | { ok: false; diffs: ExpectationDiff[] } {
  const diffs: ExpectationDiff[] = [];

  if (Math.round(provided.amountCOP) !== Math.round(draftExpected.amountCOP)) {
    diffs.push({
      field: "amountCOP",
      draftValue: Math.round(draftExpected.amountCOP),
      providedValue: Math.round(provided.amountCOP),
    });
  }

  const providedDay = provided.occurredAt.trim().slice(0, 10);
  const draftDay = draftExpected.occurredAt.trim().slice(0, 10);
  if (providedDay !== draftDay) {
    diffs.push({
      field: "occurredAt",
      draftValue: draftDay,
      providedValue: providedDay,
    });
  }

  if (!namesMatchLoosely(draftExpected.counterpartyName, provided.counterpartyName)) {
    diffs.push({
      field: "counterpartyName",
      draftValue: draftExpected.counterpartyName,
      providedValue: provided.counterpartyName,
    });
  }

  if (draftExpected.accountName) {
    const providedAcc = provided.accountName?.trim() ?? "";
    if (!providedAcc || !namesMatchLoosely(draftExpected.accountName, providedAcc)) {
      diffs.push({
        field: "accountName",
        draftValue: draftExpected.accountName,
        providedValue: providedAcc || null,
      });
    }
  }

  if (diffs.length > 0) {
    return { ok: false, diffs };
  }
  return { ok: true, diffs: [] };
}

/**
 * Evalúa las reglas de escalamiento (§3.4) para exigir confirmación explícita
 * del socio (`requiresUserConfirmation: true` → `userConfirmed: true`).
 */
export function evaluateConfirmationEscalation(params: {
  amountCOP: number;
  occurredAt: Date;
  now?: Date;
  confirmAboveCOP: number;
  backdateDaysWithoutConfirm: number;
  matchConfidence?: number | null;
  createsNewEntity?: string[];
  duplicateSuspectCount?: number;
  extraReasons?: string[];
}): { requiresUserConfirmation: boolean; reasons: string[] } {
  const now = params.now ?? new Date();
  const reasons: string[] = [];

  if (params.amountCOP > params.confirmAboveCOP) {
    reasons.push(
      `Monto ($${Math.round(params.amountCOP).toLocaleString("es-CO")} COP) supera el umbral de confirmación ($${Math.round(params.confirmAboveCOP).toLocaleString("es-CO")} COP).`,
    );
  }

  if (params.amountCOP > 0 && params.amountCOP < 1000) {
    reasons.push(
      `Monto menor a $1.000 COP ($${params.amountCOP}): posible error de miles (R-GEN-01).`,
    );
  }

  const daysBack = bogotaDayDiff(params.occurredAt, now);
  if (daysBack > params.backdateDaysWithoutConfirm) {
    reasons.push(
      `Fecha retroactiva (${bogotaDateKey(params.occurredAt)}, hace ${daysBack} días) supera el límite de ${params.backdateDaysWithoutConfirm} días sin confirmación.`,
    );
  }

  if (
    typeof params.matchConfidence === "number" &&
    params.matchConfidence < 80
  ) {
    reasons.push(
      `Match de baja confianza (${params.matchConfidence}%): confirma que corresponde al destinatario correcto.`,
    );
  }

  if (params.createsNewEntity && params.createsNewEntity.length > 0) {
    reasons.push(
      `Creará registro(s) nuevo(s): ${params.createsNewEntity.join(", ")}.`,
    );
  }

  if ((params.duplicateSuspectCount ?? 0) > 0) {
    reasons.push(
      `Sospecha de movimiento duplicado (R-PAG-05): existen ${params.duplicateSuspectCount} registro(s) similares.`,
    );
  }

  if (params.extraReasons && params.extraReasons.length > 0) {
    reasons.push(...params.extraReasons);
  }

  return {
    requiresUserConfirmation: reasons.length > 0,
    reasons,
  };
}

export async function evaluateConfirmationWithPolicy(params: {
  amountCOP: number;
  occurredAt: Date;
  matchConfidence?: number | null;
  createsNewEntity?: string[];
  duplicateSuspectCount?: number;
  extraReasons?: string[];
}) {
  const policy = await getAgentPolicies();
  return evaluateConfirmationEscalation({
    ...params,
    confirmAboveCOP: policy.confirmAboveCOP,
    backdateDaysWithoutConfirm: policy.backdateDaysWithoutConfirm,
  });
}

export async function upsertAgentDraft(params: {
  draftId?: string;
  kind: DraftKind;
  status: "needs_info" | "ready";
  actor: McpActor;
  inputPayload: Record<string, unknown>;
  resolvedPayload: Record<string, unknown>;
  previewPayload: DraftPreview | null;
  checksPayload: RuleCheckItem[];
  missingPayload: DraftMissingItem[];
  targetFingerprint: string | null;
  expectedSummary: DraftExpectedSummary | null;
  requiresUserConfirmation: boolean;
  confirmationReasons: string[];
}): Promise<{ id: string; expiresAt: Date }> {
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + (params.status === "ready" ? READY_TTL_MS : NEEDS_INFO_TTL_MS),
  );

  if (params.draftId) {
    const [existing] = await db
      .select()
      .from(agentDrafts)
      .where(
        and(
          eq(agentDrafts.id, params.draftId),
          eq(agentDrafts.actorUserId, params.actor.userId),
          inArray(agentDrafts.status, ["needs_info", "ready", "stale"]),
        ),
      )
      .limit(1);

    if (existing) {
      const [updated] = await db
        .update(agentDrafts)
        .set({
          kind: params.kind,
          status: params.status,
          inputPayload: params.inputPayload,
          resolvedPayload: params.resolvedPayload,
          previewPayload: params.previewPayload ?? {},
          checksPayload: params.checksPayload,
          missingPayload: params.missingPayload,
          targetFingerprint: params.targetFingerprint,
          expectedSummary: params.expectedSummary ?? {},
          requiresUserConfirmation: params.requiresUserConfirmation,
          confirmationReasons: params.confirmationReasons,
          expiresAt,
          updatedAt: now,
        })
        .where(eq(agentDrafts.id, existing.id))
        .returning({ id: agentDrafts.id, expiresAt: agentDrafts.expiresAt });
      return updated;
    }
  }

  const [created] = await db
    .insert(agentDrafts)
    .values({
      kind: params.kind,
      status: params.status,
      actorUserId: params.actor.userId,
      actorName: params.actor.name,
      clientId: params.actor.clientId,
      clientName: params.actor.clientName,
      inputPayload: params.inputPayload,
      resolvedPayload: params.resolvedPayload,
      previewPayload: params.previewPayload ?? {},
      checksPayload: params.checksPayload,
      missingPayload: params.missingPayload,
      targetFingerprint: params.targetFingerprint,
      expectedSummary: params.expectedSummary ?? {},
      requiresUserConfirmation: params.requiresUserConfirmation,
      confirmationReasons: params.confirmationReasons,
      expiresAt,
    })
    .returning({ id: agentDrafts.id, expiresAt: agentDrafts.expiresAt });

  return created;
}

export type CommitDraftOutcome =
  | {
      status: "committed" | "already_committed";
      draftId: string;
      entityType: string;
      entityId: string;
      receipt: string;
    }
  | {
      status: "mismatch";
      draftId: string;
      message: string;
      diffs: ExpectationDiff[];
    }
  | {
      status: "confirmation_required";
      draftId: string;
      message: string;
      reasons: string[];
    }
  | {
      status: "stale" | "blocked" | "expired" | "not_ready" | "not_found";
      draftId: string;
      ruleId?: string;
      message: string;
    };

export async function commitAgentDraft(params: {
  draftId: string;
  expected: ModelExpectedInput;
  userConfirmed?: boolean;
  actor: McpActor;
}): Promise<CommitDraftOutcome> {
  const [draft] = await db
    .select()
    .from(agentDrafts)
    .where(
      and(
        eq(agentDrafts.id, params.draftId),
        eq(agentDrafts.actorUserId, params.actor.userId),
      ),
    )
    .limit(1);

  if (!draft) {
    return {
      status: "not_found",
      draftId: params.draftId,
      message: "Borrador no encontrado o pertenece a otro socio.",
    };
  }

  if (draft.status === "committed") {
    return {
      status: "already_committed",
      draftId: draft.id,
      entityType: draft.resultEntityType ?? draft.kind,
      entityId: draft.resultEntityId ?? "",
      receipt: draft.resultReceipt ?? "Operación ya confirmada previamente.",
    };
  }

  if (draft.status !== "ready") {
    return {
      status: "not_ready",
      draftId: draft.id,
      message: `El borrador no está listo para confirmar (estado actual: ${draft.status}).`,
    };
  }

  const now = new Date();
  if (new Date(draft.expiresAt).getTime() <= now.getTime()) {
    await db
      .update(agentDrafts)
      .set({ status: "expired", updatedAt: now })
      .where(eq(agentDrafts.id, draft.id));
    return {
      status: "expired",
      draftId: draft.id,
      message: "El borrador expiró (TTL 30 min). Vuelve a prepararlo con prepare_*.",
    };
  }

  // 1. Verificación del modelo (§3.2)
  const expectedSummary = draft.expectedSummary as DraftExpectedSummary;
  const check = verifyModelExpectations(expectedSummary, params.expected);
  if (!check.ok) {
    return {
      status: "mismatch",
      draftId: draft.id,
      message:
        "Los valores de `expected` no coinciden con el borrador. Relee la evidencia original y verifica monto, contraparte, cuenta y fecha antes de confirmar.",
      diffs: check.diffs,
    };
  }

  // 2. Confirmación explícita del socio (§3.4)
  if (draft.requiresUserConfirmation && !params.userConfirmed) {
    return {
      status: "confirmation_required",
      draftId: draft.id,
      message:
        "Esta operación requiere confirmación explícita del socio antes de ejecutarse. Pide confirmación y vuelve a llamar `commit_draft` con `userConfirmed: true`.",
      reasons: (draft.confirmationReasons as string[]) ?? [],
    };
  }

  const executor = commitExecutors.get(draft.kind as DraftKind);
  if (!executor) {
    return {
      status: "blocked",
      draftId: draft.id,
      message: `No existe ejecutor registrado para borradores de tipo "${draft.kind}".`,
    };
  }

  // 3. Claim atómico + verificación de servidor + ejecución en la MISMA transacción (§3.3)
  let revalidateList: RevalidateDomain[] = [];

  try {
    const txResult = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(agentDrafts)
        .set({ status: "committing", updatedAt: new Date() })
        .where(
          and(
            eq(agentDrafts.id, draft.id),
            eq(agentDrafts.actorUserId, params.actor.userId),
            eq(agentDrafts.status, "ready"),
            sql`${agentDrafts.expiresAt} > now()`,
          ),
        )
        .returning();

      if (!claimed) {
        return {
          outcome: {
            status: "not_ready" as const,
            draftId: draft.id,
            message:
              "El borrador ya está siendo procesado, fue confirmado por otra solicitud o expiró.",
          },
          revalidate: [] as RevalidateDomain[],
        };
      }

      const verification = await executor.verifyBeforeCommit(tx, claimed);
      if (!verification.ok) {
        if (verification.stale) {
          await tx
            .update(agentDrafts)
            .set({
              status: "stale",
              errorMessage: verification.reason,
              updatedAt: new Date(),
            })
            .where(eq(agentDrafts.id, claimed.id));
          return {
            outcome: {
              status: "stale" as const,
              draftId: claimed.id,
              message: `${verification.reason} Vuelve a llamar prepare_* para obtener un borrador actualizado.`,
            },
            revalidate: [] as RevalidateDomain[],
          };
        }

        await tx
          .update(agentDrafts)
          .set({
            status: "failed",
            errorMessage: verification.reason,
            updatedAt: new Date(),
          })
          .where(eq(agentDrafts.id, claimed.id));
        return {
          outcome: {
            status: "blocked" as const,
            draftId: claimed.id,
            ruleId: verification.ruleId,
            message: verification.reason,
          },
          revalidate: [] as RevalidateDomain[],
        };
      }

      const resolved = claimed.resolvedPayload as Record<string, unknown>;
      const occurredAtIso =
        typeof resolved.occurredAtIso === "string"
          ? resolved.occurredAtIso
          : `${expectedSummary.occurredAt}T12:00:00-05:00`;
      const occurredAt = new Date(occurredAtIso);

      const serviceCtx: ServiceContext = {
        tx,
        actor: {
          userId: params.actor.userId,
          name: params.actor.name,
          role: params.actor.role,
          channel: "mcp",
          clientId: params.actor.clientId,
          draftId: claimed.id,
        },
        occurredAt: Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt,
        idempotencyKey: claimed.id,
      };

      const commitRes = await executor.execute(tx, claimed, serviceCtx);

      await recordAudit(
        {
          userId: params.actor.userId,
          userName: params.actor.name,
          action: commitRes.auditAction,
          entityType: commitRes.entityType,
          entityId: commitRes.entityId,
          changes: commitRes.auditChanges,
          channel: "mcp",
          clientId: params.actor.clientId,
          draftId: claimed.id,
        },
        tx,
      );

      if (commitRes.learnedPayerAlias) {
        const normName = normalizeSearchText(commitRes.learnedPayerAlias.rawName);
        if (normName.length >= 3) {
          await tx
            .insert(payerAliases)
            .values({
              normalizedName: normName,
              rawName: commitRes.learnedPayerAlias.rawName.trim(),
              customerId: commitRes.learnedPayerAlias.customerId,
              phone: commitRes.learnedPayerAlias.phone ?? null,
              confidence: 92,
              hitCount: 1,
            })
            .onConflictDoUpdate({
              target: [payerAliases.normalizedName, payerAliases.customerId],
              set: {
                hitCount: sql`${payerAliases.hitCount} + 1`,
                updatedAt: new Date(),
              },
            });
        }
      }

      await tx
        .update(agentDrafts)
        .set({
          status: "committed",
          resultEntityType: commitRes.entityType,
          resultEntityId: commitRes.entityId,
          resultReceipt: commitRes.receipt,
          committedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(agentDrafts.id, claimed.id));

      return {
        outcome: {
          status: "committed" as const,
          draftId: claimed.id,
          entityType: commitRes.entityType,
          entityId: commitRes.entityId,
          receipt: commitRes.receipt,
        },
        revalidate: commitRes.revalidate,
      };
    });

    revalidateList = txResult.revalidate;
    if (revalidateList.length > 0) {
      revalidateDomains(...revalidateList);
    }
    return txResult.outcome;
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Error al ejecutar borrador";
    await db
      .update(agentDrafts)
      .set({
        status: "failed",
        errorMessage: msg,
        updatedAt: new Date(),
      })
      .where(eq(agentDrafts.id, draft.id))
      .catch(() => {});
    throw error;
  }
}

export async function cancelAgentDraft(params: {
  draftId: string;
  actor: McpActor;
}): Promise<{ cancelled: boolean; message: string }> {
  const [updated] = await db
    .update(agentDrafts)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(
      and(
        eq(agentDrafts.id, params.draftId),
        eq(agentDrafts.actorUserId, params.actor.userId),
        inArray(agentDrafts.status, ["needs_info", "ready", "stale"]),
      ),
    )
    .returning({ id: agentDrafts.id });

  if (!updated) {
    return {
      cancelled: false,
      message: "No se pudo cancelar el borrador (no existe, pertenece a otro socio o ya fue ejecutado).",
    };
  }
  return {
    cancelled: true,
    message: `Borrador ${updated.id} cancelado.`,
  };
}

/**
 * Limpieza diaria (Inngest): marca borradores vencidos como `expired` y purga
 * borradores `expired`/`cancelled` con más de 30 días.
 */
export async function cleanupExpiredAgentDrafts(now: Date = new Date()) {
  const expiredRows = await db
    .update(agentDrafts)
    .set({ status: "expired", updatedAt: now })
    .where(
      and(
        inArray(agentDrafts.status, ["needs_info", "ready"]),
        lt(agentDrafts.expiresAt, now),
      ),
    )
    .returning({ id: agentDrafts.id });

  const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const purgedRows = await db
    .delete(agentDrafts)
    .where(
      and(
        inArray(agentDrafts.status, ["expired", "cancelled"]),
        lt(agentDrafts.updatedAt, cutoff),
      ),
    )
    .returning({ id: agentDrafts.id });

  return {
    expiredCount: expiredRows.length,
    purgedCount: purgedRows.length,
  };
}
