import { db } from "@/db";
import {
  cashMovements,
  creditorMovements,
  creditors,
  customers,
  layawaySchedule,
  layaways,
  loanSchedule,
  loans,
  providers,
  purchases,
} from "@/db/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  computeTargetFingerprint,
  evaluateConfirmationWithPolicy,
  registerDraftCommitExecutor,
  upsertAgentDraft,
  type DraftMissingItem,
  type PrepareDraftResponse,
  type RuleCheckItem,
} from "./agent-draft-service";
import { getCashAccountBalance, getCashAccountsWithBalance } from "./cash-service";
import { matchCashAccountFromList } from "./agent-query-service";
import {
  findDuplicateCashMovements,
  planInstallmentAllocation,
  type OpenScheduleSlot,
} from "./payment-matching-service";
import { addLayawayPayment, registerCreditPayment } from "./layaway-service";
import { registerLoanPayment } from "./loan-service";
import { PurchaseService } from "./purchase-service";
import { registerCreditorPayment } from "./creditor-service";
import { applyAbonoCapital, type CapitalStrategy } from "@/lib/credit/payments";
import type { PaymentMethod } from "@/constants/payment-methods";
import { bogotaDateKey } from "@/lib/credit/daily-board";
import { formatBogotaHumanDate, parseBogotaIsoDate } from "@/mcp/sanitize";
import type { McpActor } from "@/mcp/actor";
import type { DbExecutor } from "./service-context";

function fmtCOP(amount: number): string {
  return `$${Math.round(amount).toLocaleString("es-CO")} COP`;
}

function defaultMethodForAccountType(type: string): PaymentMethod {
  if (type === "cash") return "cash";
  if (type === "wallet") return "wallet";
  if (type === "card_processor") return "card";
  return "transfer";
}

function parseCandidateId(candidateId?: string): {
  targetType?: string;
  targetId?: string;
} {
  if (!candidateId) return {};
  const idx = candidateId.indexOf(":");
  if (idx <= 0) return {};
  return {
    targetType: candidateId.slice(0, idx),
    targetId: candidateId.slice(idx + 1),
  };
}

// ── Snapshot helpers for fingerprint verification ───────────────────

async function loadIncomingTargetSnapshot(
  executor: DbExecutor,
  targetType: "credito" | "apartado" | "prestamo",
  targetId: string,
) {
  if (targetType === "credito" || targetType === "apartado") {
    const [lay] = await executor
      .select({
        id: layaways.id,
        type: layaways.type,
        status: layaways.status,
        totalAmount: layaways.totalAmount,
        outstandingPrincipal: layaways.outstandingPrincipal,
        interestRate: layaways.interestRate,
        customerId: layaways.customerId,
        customerName: customers.name,
        customerPhone: customers.phone,
      })
      .from(layaways)
      .innerJoin(customers, eq(layaways.customerId, customers.id))
      .where(eq(layaways.id, targetId))
      .limit(1);

    if (!lay) return null;

    if (lay.type === "credito") {
      const sched = await executor
        .select()
        .from(layawaySchedule)
        .where(eq(layawaySchedule.layawayId, lay.id))
        .orderBy(asc(layawaySchedule.number));

      const openSlots: OpenScheduleSlot[] = sched
        .filter((s) => s.status !== "pagada")
        .map((s) => {
          const total = Math.round(Number(s.totalAmount));
          const paid = Math.round(Number(s.paidAmount ?? 0));
          return {
            number: s.number,
            dueDateBogota: bogotaDateKey(new Date(s.dueDate)),
            totalAmountCOP: total,
            paidAmountCOP: paid,
            remainingCOP: Math.max(0, total - paid),
            status: s.status,
          };
        });

      const fingerprint = computeTargetFingerprint({
        kind: "credito",
        id: lay.id,
        status: lay.status,
        outstandingPrincipal: lay.outstandingPrincipal,
        openSlots,
      });

      return {
        kind: "credito" as const,
        status: lay.status,
        customerId: lay.customerId,
        customerName: lay.customerName,
        customerPhone: lay.customerPhone,
        interestRate: Number(lay.interestRate ?? 0),
        outstandingPrincipal: Math.round(Number(lay.outstandingPrincipal ?? 0)),
        balanceCOP: openSlots.reduce((s, x) => s + x.remainingCOP, 0),
        schedule: sched,
        openSlots,
        fingerprint,
      };
    }

    // Apartado sin interés
    const [paidRow] = await executor
      .select({
        total: sql<number>`COALESCE(SUM(CASE WHEN ${cashMovements.direction} = 'in' THEN CAST(${cashMovements.amount} AS DECIMAL) ELSE 0 END), 0)`.mapWith(
          Number,
        ),
      })
      .from(cashMovements)
      .where(
        and(
          eq(cashMovements.sourceId, lay.id),
          eq(cashMovements.sourceType, "layaway_deposit"),
          eq(cashMovements.status, "posted"),
        ),
      );
    const totalPaid = Math.round(paidRow?.total ?? 0);
    const balanceCOP = Math.max(0, Math.round(Number(lay.totalAmount)) - totalPaid);

    const fingerprint = computeTargetFingerprint({
      kind: "apartado",
      id: lay.id,
      status: lay.status,
      totalPaid,
      balanceCOP,
    });

    return {
      kind: "apartado" as const,
      status: lay.status,
      customerId: lay.customerId,
      customerName: lay.customerName,
      customerPhone: lay.customerPhone,
      interestRate: 0,
      outstandingPrincipal: balanceCOP,
      balanceCOP,
      schedule: [],
      openSlots: [] as OpenScheduleSlot[],
      fingerprint,
    };
  }

  // Préstamo
  const [loan] = await executor
    .select({
      id: loans.id,
      status: loans.status,
      outstandingPrincipal: loans.outstandingPrincipal,
      interestRate: loans.interestRate,
      customerId: loans.customerId,
      customerName: customers.name,
      customerPhone: customers.phone,
    })
    .from(loans)
    .innerJoin(customers, eq(loans.customerId, customers.id))
    .where(eq(loans.id, targetId))
    .limit(1);

  if (!loan) return null;

  const sched = await executor
    .select()
    .from(loanSchedule)
    .where(eq(loanSchedule.loanId, loan.id))
    .orderBy(asc(loanSchedule.number));

  const openSlots: OpenScheduleSlot[] = sched
    .filter((s) => s.status !== "pagada")
    .map((s) => {
      const total = Math.round(Number(s.totalAmount));
      const paid = Math.round(Number(s.paidAmount ?? 0));
      return {
        number: s.number,
        dueDateBogota: bogotaDateKey(new Date(s.dueDate)),
        totalAmountCOP: total,
        paidAmountCOP: paid,
        remainingCOP: Math.max(0, total - paid),
        status: s.status,
      };
    });

  const fingerprint = computeTargetFingerprint({
    kind: "prestamo",
    id: loan.id,
    status: loan.status,
    outstandingPrincipal: loan.outstandingPrincipal,
    openSlots,
  });

  return {
    kind: "prestamo" as const,
    status: loan.status,
    customerId: loan.customerId,
    customerName: loan.customerName,
    customerPhone: loan.customerPhone,
    interestRate: Number(loan.interestRate),
    outstandingPrincipal: Math.round(Number(loan.outstandingPrincipal)),
    balanceCOP: openSlots.reduce((s, x) => s + x.remainingCOP, 0),
    schedule: sched,
    openSlots,
    fingerprint,
  };
}

async function loadOutgoingTargetSnapshot(
  executor: DbExecutor,
  targetType: "purchase" | "creditor",
  targetId: string,
) {
  if (targetType === "purchase") {
    const [row] = await executor
      .select({
        id: purchases.id,
        status: purchases.status,
        paymentStatus: purchases.paymentStatus,
        invoiceNumber: purchases.invoiceNumber,
        totalAmount: purchases.totalAmount,
        amountPaid: purchases.amountPaid,
        providerName: providers.name,
      })
      .from(purchases)
      .innerJoin(providers, eq(purchases.providerId, providers.id))
      .where(eq(purchases.id, targetId))
      .limit(1);

    if (!row) return null;
    const pendingCOP = Math.max(
      0,
      Math.round(Number(row.totalAmount) - Number(row.amountPaid)),
    );
    return {
      kind: "purchase" as const,
      id: row.id,
      status: row.status,
      counterpartyName: row.providerName,
      label: row.invoiceNumber ? `Compra ${row.invoiceNumber}` : `Compra #${row.id.slice(0, 8)}`,
      pendingCOP,
      fingerprint: computeTargetFingerprint({
        kind: "purchase",
        id: row.id,
        status: row.status,
        amountPaid: row.amountPaid,
        pendingCOP,
      }),
    };
  }

  const [row] = await executor
    .select({
      id: creditors.id,
      name: creditors.name,
      isActive: creditors.isActive,
      outstanding: sql<number>`COALESCE(
        SUM(CASE WHEN ${creditorMovements.kind} IN ('loan','fee','interest') THEN CAST(${creditorMovements.amount} AS DECIMAL) ELSE 0 END)
        - SUM(CASE WHEN ${creditorMovements.kind} = 'payment' THEN CAST(${creditorMovements.amount} AS DECIMAL) ELSE 0 END),
        0
      )`.mapWith(Number),
    })
    .from(creditors)
    .leftJoin(creditorMovements, eq(creditorMovements.creditorId, creditors.id))
    .where(eq(creditors.id, targetId))
    .groupBy(creditors.id);

  if (!row) return null;
  const pendingCOP = Math.max(0, Math.round(row.outstanding));
  return {
    kind: "creditor" as const,
    id: row.id,
    status: row.isActive ? "active" : "inactive",
    counterpartyName: row.name,
    label: `Acreedor ${row.name}`,
    pendingCOP,
    fingerprint: computeTargetFingerprint({
      kind: "creditor",
      id: row.id,
      isActive: row.isActive,
      pendingCOP,
    }),
  };
}

// ── Prepare Incoming Payment ────────────────────────────────────────

export interface PrepareIncomingPaymentInput {
  draftId?: string;
  candidateId?: string;
  targetType?: "credito" | "apartado" | "prestamo";
  targetId?: string;
  amountCOP: number;
  paymentType?: "cuota" | "abono_cuota" | "solo_interes" | "abono_capital" | "abono_sin_interes";
  scheduleNumber?: number;
  capitalStrategy?: CapitalStrategy;
  accountId?: string;
  accountHint?: string;
  paymentMethod?: PaymentMethod;
  occurredAt?: string;
  referenceCode?: string;
  notes?: string;
  payerName?: string;
  matchConfidence?: number;
}

export async function prepareIncomingPaymentDraft(
  input: PrepareIncomingPaymentInput,
  actor: McpActor,
): Promise<PrepareDraftResponse> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];

  const parsedCand = parseCandidateId(input.candidateId);
  const targetType = (input.targetType ?? parsedCand.targetType) as
    | "credito"
    | "apartado"
    | "prestamo"
    | undefined;
  const targetId = input.targetId ?? parsedCand.targetId;

  if (!targetType || !targetId) {
    missing.push({
      field: "candidateId",
      question:
        "Indica a qué crédito, apartado o préstamo aplica el pago (usa `match_payment` primero).",
    });
  }

  // Fecha real (R-PAG-05)
  const occurredAtDate = input.occurredAt ? parseBogotaIsoDate(input.occurredAt) : null;
  if (!occurredAtDate) {
    missing.push({
      field: "occurredAt",
      question: "¿Cuál es la fecha real del pago? (YYYY-MM-DD, hora Colombia)",
    });
  } else {
    checks.push({
      rule: "R-PAG-05",
      result: "pass",
      detail: `Fecha real registrada: ${bogotaDateKey(occurredAtDate)} (${formatBogotaHumanDate(occurredAtDate)}).`,
    });
  }

  // Cuenta destino (R-CAJ-01)
  const { accounts } = await getCashAccountsWithBalance();
  const accResolution = matchCashAccountFromList(
    accounts,
    input.accountId ?? input.accountHint,
  );
  if (accResolution.status !== "matched" || !accResolution.account) {
    missing.push({
      field: "accountId",
      question:
        accResolution.status === "ambiguous"
          ? `"${input.accountHint}" es ambiguo (R-CAJ-01). Elige la cuenta con titular:`
          : "¿A qué cuenta (banco y titular) ingresó el pago?",
      options: accResolution.candidates.map((a) => a.name),
    });
    checks.push({
      rule: "R-CAJ-01",
      result: "warn",
      detail: "Cuenta destino aún sin resolver inequívocamente.",
    });
  } else {
    checks.push({
      rule: "R-CAJ-01",
      result: "pass",
      detail: `Cuenta destino resuelta: ${accResolution.account.name}.`,
    });
  }

  const target =
    targetType && targetId
      ? await loadIncomingTargetSnapshot(db, targetType, targetId)
      : null;

  if (targetType && targetId && !target) {
    checks.push({
      rule: "R-PAG-01",
      result: "fail",
      detail: `No existe ${targetType} con ID ${targetId}.`,
    });
    return {
      status: "blocked",
      draftId: null,
      kind: "incoming_payment",
      missing,
      resolved: {},
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  if (target && target.status !== "active") {
    checks.push({
      rule: "R-PAG-08",
      result: "fail",
      detail: `La obligación está en estado "${target.status}" (debe estar "active").`,
    });
    return {
      status: "blocked",
      draftId: null,
      kind: "incoming_payment",
      missing,
      resolved: {},
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  // Validar reglas específicas de pago (R-PAG-01, R-PAG-02, R-PAG-03, R-PAG-04)
  let resolvedPaymentType = input.paymentType;
  let resolvedScheduleNumber = input.scheduleNumber;
  let blocked = false;

  if (target) {
    if (target.kind === "apartado") {
      resolvedPaymentType = "abono_sin_interes";
      if (input.amountCOP > target.balanceCOP) {
        blocked = true;
        checks.push({
          rule: "R-PAG-04",
          result: "fail",
          detail: `El abono (${fmtCOP(input.amountCOP)}) supera el saldo del apartado (${fmtCOP(target.balanceCOP)}).`,
        });
      } else {
        checks.push({
          rule: "R-PAG-04",
          result: "pass",
          detail: `Abono válido sobre saldo del apartado (${fmtCOP(target.balanceCOP)}).`,
        });
      }
    } else {
      // Crédito o préstamo con cronograma
      const plan = planInstallmentAllocation(target.openSlots, input.amountCOP);
      const firstOpen = target.openSlots[0];

      if (!resolvedPaymentType) {
        if (firstOpen && input.amountCOP === firstOpen.remainingCOP) {
          resolvedPaymentType = firstOpen.paidAmountCOP > 0 ? "abono_cuota" : "cuota";
          resolvedScheduleNumber = firstOpen.number;
        } else if (firstOpen && input.amountCOP < firstOpen.remainingCOP) {
          resolvedPaymentType = "abono_cuota";
          resolvedScheduleNumber = firstOpen.number;
        } else if (plan.steps.length > 1) {
          blocked = true;
          checks.push({
            rule: "R-PAG-03",
            result: "fail",
            detail: `El monto (${fmtCOP(input.amountCOP)}) cubre ${plan.steps.length} cuotas (${plan.steps.map((s) => `#${s.scheduleNumber}: ${fmtCOP(s.amountCOP)}`).join(", ")}). Sin sobrepago: prepara un borrador por cada cuota en orden.${plan.surplusQuestion ? ` ${plan.surplusQuestion}` : ""}`,
          });
        } else {
          missing.push({
            field: "paymentType",
            question:
              "Especifica el tipo de pago (cuota, abono_cuota, solo_interes o abono_capital).",
            options: ["cuota", "abono_cuota", "solo_interes", "abono_capital"],
          });
        }
      }

      if (resolvedPaymentType && resolvedPaymentType !== "abono_capital") {
        resolvedScheduleNumber = resolvedScheduleNumber ?? firstOpen?.number;
        const slot = target.openSlots.find((s) => s.number === resolvedScheduleNumber);

        if (!slot) {
          blocked = true;
          checks.push({
            rule: "R-PAG-01",
            result: "fail",
            detail: `La cuota #${resolvedScheduleNumber ?? "?"} no existe o ya fue pagada.`,
          });
        } else if (resolvedPaymentType === "cuota") {
          if (slot.paidAmountCOP > 0) {
            // Ya tiene abono parcial → usar abono_cuota por el saldo exacto
            if (Math.abs(input.amountCOP - slot.remainingCOP) <= 1) {
              resolvedPaymentType = "abono_cuota";
            } else {
              blocked = true;
              checks.push({
                rule: "R-PAG-01",
                result: "fail",
                detail: `La cuota #${slot.number} tiene abono parcial; su saldo restante es ${fmtCOP(slot.remainingCOP)}.`,
              });
            }
          } else if (Math.abs(input.amountCOP - slot.totalAmountCOP) > 1) {
            blocked = true;
            checks.push({
              rule: "R-PAG-03",
              result: "fail",
              detail: `El monto (${fmtCOP(input.amountCOP)}) no coincide con la cuota #${slot.number} (${fmtCOP(slot.totalAmountCOP)}). Usa abono_cuota si es menor, o divide en varios borradores si cubre más de una cuota.`,
            });
          } else {
            checks.push({
              rule: "R-PAG-01",
              result: "pass",
              detail: `Pago completo de cuota #${slot.number} (${fmtCOP(slot.totalAmountCOP)}).`,
            });
          }
        } else if (resolvedPaymentType === "abono_cuota") {
          if (input.amountCOP > slot.remainingCOP) {
            blocked = true;
            checks.push({
              rule: "R-PAG-03",
              result: "fail",
              detail: `El abono (${fmtCOP(input.amountCOP)}) supera el saldo restante de la cuota #${slot.number} (${fmtCOP(slot.remainingCOP)}).`,
            });
          } else {
            checks.push({
              rule: "R-PAG-01",
              result: "pass",
              detail: `Abono parcial válido a cuota #${slot.number} (saldo actual ${fmtCOP(slot.remainingCOP)}).`,
            });
          }
        } else if (resolvedPaymentType === "solo_interes") {
          const schedRow = target.schedule.find((s) => s.number === slot.number);
          const expectedInterest = Math.round(Number(schedRow?.interest ?? 0));
          if (expectedInterest > 0 && Math.abs(input.amountCOP - expectedInterest) > 100) {
            checks.push({
              rule: "R-PAG-01",
              result: "warn",
              detail: `El interés calculado de la cuota #${slot.number} es ${fmtCOP(expectedInterest)}, distinto al monto ingresado (${fmtCOP(input.amountCOP)}).`,
            });
          } else {
            checks.push({
              rule: "R-PAG-01",
              result: "pass",
              detail: `Pago solo_interes en cuota #${slot.number} (el cronograma no avanza).`,
            });
          }
        }
      } else if (resolvedPaymentType === "abono_capital") {
        if (!input.capitalStrategy) {
          missing.push({
            field: "capitalStrategy",
            question:
              "Un abono a capital requiere estrategia (R-PAG-01): ¿reducir plazo conservando cuota (`reduce_term`) o bajar cuota (`reduce_installment`)?",
            options: ["reduce_term", "reduce_installment"],
          });
        } else {
          // Verificar R-PAG-02 ejecutando applyAbonoCapital en modo simulación pura
          try {
            const schedEntries = target.schedule.map((s) => ({
              number: s.number,
              dueDate: new Date(s.dueDate),
              principal: Number(s.principal),
              interest: Number(s.interest),
              totalAmount: Number(s.totalAmount),
              remainingBalance: Number(s.remainingBalance),
              status: s.status as "pendiente" | "pagada" | "vencida",
              paidAt: s.paidAt ? new Date(s.paidAt) : null,
              paidAmount: Number(s.paidAmount ?? 0),
            }));
            applyAbonoCapital(
              {
                schedule: schedEntries,
                outstandingPrincipal: target.outstandingPrincipal,
              },
              input.amountCOP,
              input.capitalStrategy,
              target.interestRate,
              occurredAtDate ?? new Date(),
            );
            checks.push({
              rule: "R-PAG-02",
              result: "pass",
              detail: `Abono a capital (${input.capitalStrategy}) validado sin cuotas vencidas ni parciales.`,
            });
          } catch (err) {
            blocked = true;
            checks.push({
              rule: "R-PAG-02",
              result: "fail",
              detail: err instanceof Error ? err.message : "Abono a capital bloqueado.",
            });
          }
        }
      }
    }
  }

  if (blocked) {
    return {
      status: "blocked",
      draftId: null,
      kind: "incoming_payment",
      missing,
      resolved: target
        ? {
            targetType: target.kind,
            targetId,
            customerName: target.customerName,
            balanceCOP: target.balanceCOP,
          }
        : {},
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  // Duplicados (R-PAG-05)
  const duplicates =
    accResolution.account && occurredAtDate
      ? await findDuplicateCashMovements({
          direction: "in",
          amountCOP: input.amountCOP,
          accountId: accResolution.account.id,
          occurredAt: occurredAtDate,
          referenceCode: input.referenceCode ?? null,
        })
      : [];

  if (duplicates.length > 0) {
    checks.push({
      rule: "R-PAG-05",
      result: "warn",
      detail: `Sospecha de duplicado: ${duplicates[0].reason}.`,
    });
  }

  const isReady =
    missing.length === 0 &&
    Boolean(target) &&
    Boolean(accResolution.account) &&
    Boolean(occurredAtDate) &&
    Boolean(resolvedPaymentType);

  const escalation = occurredAtDate
    ? await evaluateConfirmationWithPolicy({
        amountCOP: input.amountCOP,
        occurredAt: occurredAtDate,
        matchConfidence: input.matchConfidence ?? null,
        duplicateSuspectCount: duplicates.length,
      })
    : { requiresUserConfirmation: false, reasons: [] };

  const paymentMethod: PaymentMethod =
    input.paymentMethod ??
    (accResolution.account
      ? defaultMethodForAccountType(accResolution.account.type)
      : "transfer");

  const occurredAtKey = occurredAtDate ? bogotaDateKey(occurredAtDate) : null;
  const occurredAtHuman = occurredAtDate ? formatBogotaHumanDate(occurredAtDate) : "";

  const resolvedPayload: Record<string, unknown> = {
    targetType: target?.kind ?? targetType ?? null,
    targetId: targetId ?? null,
    customerId: target?.customerId ?? null,
    customerName: target?.customerName ?? null,
    customerPhone: target?.customerPhone ?? null,
    amountCOP: Math.round(input.amountCOP),
    paymentType: resolvedPaymentType ?? null,
    scheduleNumber: resolvedScheduleNumber ?? null,
    capitalStrategy: input.capitalStrategy ?? null,
    accountId: accResolution.account?.id ?? null,
    accountName: accResolution.account?.name ?? null,
    paymentMethod,
    occurredAtBogota: occurredAtKey,
    occurredAtIso: occurredAtDate?.toISOString() ?? null,
    referenceCode: input.referenceCode?.trim() || null,
    notes: input.notes?.trim() || null,
    payerName: input.payerName?.trim() || null,
  };

  const preview =
    isReady && target && accResolution.account && occurredAtKey
      ? {
          summary: `Registrar ${resolvedPaymentType}${resolvedScheduleNumber ? ` (cuota #${resolvedScheduleNumber})` : ""} de ${target.customerName} por ${fmtCOP(input.amountCOP)} en "${accResolution.account.name}" el ${occurredAtHuman} (${occurredAtKey}).`,
          effects: [
            `Ingreso a caja: +${fmtCOP(input.amountCOP)} en ${accResolution.account.name} (${paymentMethod})`,
            `Aplicación en ${target.kind} ${targetId!.slice(0, 8)} (saldo previo ${fmtCOP(target.balanceCOP)})`,
          ],
          occurredAtHuman,
        }
      : null;

  const expectedSummary =
    isReady && target && accResolution.account && occurredAtKey
      ? {
          amountCOP: Math.round(input.amountCOP),
          counterpartyName: target.customerName,
          accountName: accResolution.account.name,
          occurredAt: occurredAtKey,
        }
      : null;

  const saved = await upsertAgentDraft({
    draftId: input.draftId,
    kind: "incoming_payment",
    status: isReady ? "ready" : "needs_info",
    actor,
    inputPayload: input as unknown as Record<string, unknown>,
    resolvedPayload,
    previewPayload: preview,
    checksPayload: checks,
    missingPayload: missing,
    targetFingerprint: target?.fingerprint ?? null,
    expectedSummary,
    requiresUserConfirmation: escalation.requiresUserConfirmation,
    confirmationReasons: escalation.reasons,
  });

  return {
    status: isReady ? "ready" : "needs_info",
    draftId: saved.id,
    kind: "incoming_payment",
    missing,
    resolved: resolvedPayload,
    preview,
    checks,
    requiresUserConfirmation: escalation.requiresUserConfirmation,
    reasons: escalation.reasons,
    ...(expectedSummary ? { expectedSummary } : {}),
    expiresAt: saved.expiresAt.toISOString(),
  };
}

// ── Prepare Outgoing Payment ────────────────────────────────────────

export interface PrepareOutgoingPaymentInput {
  draftId?: string;
  candidateId?: string;
  targetType?: "purchase" | "creditor";
  targetId?: string;
  amountCOP: number;
  accountId?: string;
  accountHint?: string;
  paymentMethod?: PaymentMethod;
  occurredAt?: string;
  referenceCode?: string;
  notes?: string;
}

export async function prepareOutgoingPaymentDraft(
  input: PrepareOutgoingPaymentInput,
  actor: McpActor,
): Promise<PrepareDraftResponse> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];

  const parsedCand = parseCandidateId(input.candidateId);
  const targetType = (input.targetType ?? parsedCand.targetType) as
    | "purchase"
    | "creditor"
    | undefined;
  const targetId = input.targetId ?? parsedCand.targetId;

  if (!targetType || !targetId) {
    missing.push({
      field: "candidateId",
      question: "Indica a qué compra pendiente o acreedor corresponde este pago saliente.",
    });
  }

  const occurredAtDate = input.occurredAt ? parseBogotaIsoDate(input.occurredAt) : null;
  if (!occurredAtDate) {
    missing.push({
      field: "occurredAt",
      question: "¿Cuál es la fecha real del pago saliente? (YYYY-MM-DD)",
    });
  }

  const { accounts } = await getCashAccountsWithBalance();
  const accResolution = matchCashAccountFromList(
    accounts,
    input.accountId ?? input.accountHint,
  );
  if (accResolution.status !== "matched" || !accResolution.account) {
    missing.push({
      field: "accountId",
      question:
        accResolution.status === "ambiguous"
          ? `"${input.accountHint}" es ambiguo (R-CAJ-01). Elige la cuenta con titular:`
          : "¿De qué cuenta (banco y titular) salió el dinero?",
      options: accResolution.candidates.map((a) => a.name),
    });
  } else {
    checks.push({
      rule: "R-CAJ-01",
      result: "pass",
      detail: `Cuenta origen resuelta: ${accResolution.account.name} (saldo ${fmtCOP(accResolution.account.balance)}).`,
    });

    // R-CAJ-02: No dejar cuenta en negativo
    if (accResolution.account.balance < input.amountCOP) {
      checks.push({
        rule: "R-CAJ-02",
        result: "fail",
        detail: `Fondos insuficientes en "${accResolution.account.name}": saldo ${fmtCOP(accResolution.account.balance)}, egreso ${fmtCOP(input.amountCOP)}.`,
      });
      return {
        status: "blocked",
        draftId: null,
        kind: "outgoing_payment",
        missing,
        resolved: {},
        preview: null,
        checks,
        requiresUserConfirmation: false,
        reasons: [],
      };
    }
    checks.push({
      rule: "R-CAJ-02",
      result: "pass",
      detail: `Saldo suficiente tras egreso (${fmtCOP(accResolution.account.balance - input.amountCOP)}).`,
    });
  }

  const target =
    targetType && targetId
      ? await loadOutgoingTargetSnapshot(db, targetType, targetId)
      : null;

  if (targetType && targetId && !target) {
    checks.push({
      rule: "R-PAG-07",
      result: "fail",
      detail: `No se encontró ${targetType} con ID ${targetId}.`,
    });
    return {
      status: "blocked",
      draftId: null,
      kind: "outgoing_payment",
      missing,
      resolved: {},
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  if (target && input.amountCOP > target.pendingCOP + 1) {
    checks.push({
      rule: "R-PAG-03",
      result: "fail",
      detail: `El pago (${fmtCOP(input.amountCOP)}) supera el saldo pendiente (${fmtCOP(target.pendingCOP)}).`,
    });
    return {
      status: "blocked",
      draftId: null,
      kind: "outgoing_payment",
      missing,
      resolved: {},
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  const duplicates =
    accResolution.account && occurredAtDate
      ? await findDuplicateCashMovements({
          direction: "out",
          amountCOP: input.amountCOP,
          accountId: accResolution.account.id,
          occurredAt: occurredAtDate,
          referenceCode: input.referenceCode ?? null,
        })
      : [];

  const isReady =
    missing.length === 0 &&
    Boolean(target) &&
    Boolean(accResolution.account) &&
    Boolean(occurredAtDate);

  const escalation = occurredAtDate
    ? await evaluateConfirmationWithPolicy({
        amountCOP: input.amountCOP,
        occurredAt: occurredAtDate,
        duplicateSuspectCount: duplicates.length,
      })
    : { requiresUserConfirmation: false, reasons: [] };

  const paymentMethod: PaymentMethod =
    input.paymentMethod ??
    (accResolution.account
      ? defaultMethodForAccountType(accResolution.account.type)
      : "transfer");
  const occurredAtKey = occurredAtDate ? bogotaDateKey(occurredAtDate) : null;
  const occurredAtHuman = occurredAtDate ? formatBogotaHumanDate(occurredAtDate) : "";

  const resolvedPayload: Record<string, unknown> = {
    targetType: target?.kind ?? targetType ?? null,
    targetId: targetId ?? null,
    counterpartyName: target?.counterpartyName ?? null,
    targetLabel: target?.label ?? null,
    amountCOP: Math.round(input.amountCOP),
    accountId: accResolution.account?.id ?? null,
    accountName: accResolution.account?.name ?? null,
    paymentMethod,
    occurredAtBogota: occurredAtKey,
    occurredAtIso: occurredAtDate?.toISOString() ?? null,
    referenceCode: input.referenceCode?.trim() || null,
    notes: input.notes?.trim() || null,
  };

  const preview =
    isReady && target && accResolution.account && occurredAtKey
      ? {
          summary: `Registrar pago saliente a ${target.counterpartyName} (${target.label}) por ${fmtCOP(input.amountCOP)} desde "${accResolution.account.name}" el ${occurredAtHuman} (${occurredAtKey}).`,
          effects: [
            `Egreso de caja: -${fmtCOP(input.amountCOP)} en ${accResolution.account.name}`,
            `Saldo pendiente restante en ${target.label}: ${fmtCOP(Math.max(0, target.pendingCOP - input.amountCOP))}`,
          ],
          occurredAtHuman,
        }
      : null;

  const expectedSummary =
    isReady && target && accResolution.account && occurredAtKey
      ? {
          amountCOP: Math.round(input.amountCOP),
          counterpartyName: target.counterpartyName,
          accountName: accResolution.account.name,
          occurredAt: occurredAtKey,
        }
      : null;

  const saved = await upsertAgentDraft({
    draftId: input.draftId,
    kind: "outgoing_payment",
    status: isReady ? "ready" : "needs_info",
    actor,
    inputPayload: input as unknown as Record<string, unknown>,
    resolvedPayload,
    previewPayload: preview,
    checksPayload: checks,
    missingPayload: missing,
    targetFingerprint: target?.fingerprint ?? null,
    expectedSummary,
    requiresUserConfirmation: escalation.requiresUserConfirmation,
    confirmationReasons: escalation.reasons,
  });

  return {
    status: isReady ? "ready" : "needs_info",
    draftId: saved.id,
    kind: "outgoing_payment",
    missing,
    resolved: resolvedPayload,
    preview,
    checks,
    requiresUserConfirmation: escalation.requiresUserConfirmation,
    reasons: escalation.reasons,
    ...(expectedSummary ? { expectedSummary } : {}),
    expiresAt: saved.expiresAt.toISOString(),
  };
}

// ── Commit Executors (Stage 5) ──────────────────────────────────────

let executorsRegistered = false;

export function registerPaymentCommitExecutors(): void {
  if (executorsRegistered) return;
  executorsRegistered = true;

  registerDraftCommitExecutor("incoming_payment", {
    verifyBeforeCommit: async (tx, draft) => {
      const r = draft.resolvedPayload as Record<string, unknown>;
      const targetType = r.targetType as "credito" | "apartado" | "prestamo";
      const targetId = r.targetId as string;
      const snapshot = await loadIncomingTargetSnapshot(tx, targetType, targetId);
      if (!snapshot || snapshot.status !== "active") {
        return {
          ok: false,
          stale: true,
          reason: "La obligación ya no existe o dejó de estar activa.",
        };
      }
      if (draft.targetFingerprint && snapshot.fingerprint !== draft.targetFingerprint) {
        return {
          ok: false,
          stale: true,
          reason: "El saldo o cronograma de la obligación cambió desde que se preparó el borrador.",
        };
      }
      return { ok: true };
    },
    execute: async (tx, draft, ctx) => {
      const r = draft.resolvedPayload as Record<string, unknown>;
      const targetType = r.targetType as "credito" | "apartado" | "prestamo";
      const targetId = r.targetId as string;
      const amountCOP = Number(r.amountCOP);
      const accountId = r.accountId as string;
      const accountName = r.accountName as string;
      const paymentMethod = r.paymentMethod as PaymentMethod;
      const customerId = r.customerId as string;
      const customerName = r.customerName as string;
      const customerPhone = (r.customerPhone as string | null) ?? null;
      const occurredAtBogota = r.occurredAtBogota as string;
      const referenceCode = (r.referenceCode as string | null) ?? undefined;
      const notes = (r.notes as string | null) ?? undefined;
      const payerName = (r.payerName as string | null) ?? null;

      if (targetType === "apartado") {
        await addLayawayPayment(
          {
            layawayId: targetId,
            amount: amountCOP,
            paymentMethod,
            accountId,
            referenceCode,
            notes,
          },
          ctx,
        );
      } else if (targetType === "credito") {
        await registerCreditPayment(
          {
            layawayId: targetId,
            type: r.paymentType as "cuota" | "solo_interes" | "abono_capital" | "abono_cuota",
            amount: amountCOP,
            scheduleNumber: (r.scheduleNumber as number | null) ?? undefined,
            capitalStrategy: (r.capitalStrategy as CapitalStrategy | null) ?? undefined,
            paymentMethod,
            accountId,
            referenceCode,
            notes,
            idempotencyKey: draft.id,
            userId: ctx.actor?.userId,
          },
          ctx,
        );
      } else {
        await registerLoanPayment(
          {
            loanId: targetId,
            type: r.paymentType as "cuota" | "solo_interes" | "abono_capital" | "abono_cuota",
            amount: amountCOP,
            scheduleNumber: (r.scheduleNumber as number | null) ?? undefined,
            capitalStrategy: (r.capitalStrategy as CapitalStrategy | null) ?? undefined,
            paymentMethod,
            accountId,
            referenceCode,
            notes,
            idempotencyKey: draft.id,
            userId: ctx.actor?.userId,
          },
          ctx,
        );
      }

      const receipt = [
        `Pago registrado (${targetType})`,
        `Cliente: ${customerName}`,
        `Monto: ${fmtCOP(amountCOP)}`,
        `Tipo: ${String(r.paymentType)}${r.scheduleNumber ? ` · Cuota #${r.scheduleNumber}` : ""}`,
        `Cuenta: ${accountName} (${paymentMethod})`,
        `Fecha: ${formatBogotaHumanDate(occurredAtBogota)} (${occurredAtBogota})`,
        referenceCode ? `Referencia: ${referenceCode}` : null,
      ]
        .filter(Boolean)
        .join("\n");

      return {
        entityType: targetType,
        entityId: targetId,
        receipt,
        auditAction: `mcp.${targetType}.payment`,
        auditChanges: {
          amountCOP: { old: null, new: amountCOP },
          accountName: { old: null, new: accountName },
          occurredAt: { old: null, new: occurredAtBogota },
        },
        revalidate: targetType === "prestamo" ? ["loans", "cash"] : ["layaways", "cash"],
        ...(payerName && payerName.toLowerCase() !== customerName.toLowerCase()
          ? {
              learnedPayerAlias: {
                rawName: payerName,
                customerId,
                phone: customerPhone,
              },
            }
          : {}),
      };
    },
  });

  registerDraftCommitExecutor("outgoing_payment", {
    verifyBeforeCommit: async (tx, draft) => {
      const r = draft.resolvedPayload as Record<string, unknown>;
      const targetType = r.targetType as "purchase" | "creditor";
      const targetId = r.targetId as string;
      const accountId = r.accountId as string;
      const amountCOP = Number(r.amountCOP);

      const [snapshot, accBalance] = await Promise.all([
        loadOutgoingTargetSnapshot(tx, targetType, targetId),
        getCashAccountBalance(accountId, tx),
      ]);

      if (!snapshot) {
        return { ok: false, stale: true, reason: "El destino del pago ya no existe." };
      }
      if (draft.targetFingerprint && snapshot.fingerprint !== draft.targetFingerprint) {
        return {
          ok: false,
          stale: true,
          reason: "El saldo pendiente del proveedor/acreedor cambió desde que se preparó el borrador.",
        };
      }
      if (accBalance.balance < amountCOP) {
        return {
          ok: false,
          stale: false,
          ruleId: "R-CAJ-02",
          reason: `Saldo insuficiente en "${accBalance.account.name}" (${fmtCOP(accBalance.balance)} < ${fmtCOP(amountCOP)}).`,
        };
      }
      return { ok: true };
    },
    execute: async (_tx, draft, ctx) => {
      const r = draft.resolvedPayload as Record<string, unknown>;
      const targetType = r.targetType as "purchase" | "creditor";
      const targetId = r.targetId as string;
      const amountCOP = Number(r.amountCOP);
      const accountId = r.accountId as string;
      const accountName = r.accountName as string;
      const paymentMethod = r.paymentMethod as PaymentMethod;
      const counterpartyName = r.counterpartyName as string;
      const occurredAtBogota = r.occurredAtBogota as string;
      const referenceCode = (r.referenceCode as string | null) ?? undefined;
      const notes = (r.notes as string | null) ?? undefined;

      if (targetType === "purchase") {
        await PurchaseService.registerPurchasePayment(
          {
            purchaseId: targetId,
            amount: amountCOP,
            accountId,
            paymentMethod,
            referenceCode,
            notes,
            idempotencyKey: draft.id,
            userId: ctx.actor!.userId,
            occurredAt: ctx.occurredAt,
          },
          ctx,
        );
      } else {
        await registerCreditorPayment(
          {
            creditorId: targetId,
            amount: amountCOP,
            accountId,
            paymentMethod,
            idempotencyKey: draft.id,
            occurredAt: ctx.occurredAt,
            notes,
          },
          ctx.actor?.userId,
          ctx,
        );
      }

      const receipt = [
        `Pago saliente registrado (${targetType})`,
        `Destinatario: ${counterpartyName}`,
        `Monto: ${fmtCOP(amountCOP)}`,
        `Cuenta: ${accountName} (${paymentMethod})`,
        `Fecha: ${formatBogotaHumanDate(occurredAtBogota)} (${occurredAtBogota})`,
        referenceCode ? `Referencia: ${referenceCode}` : null,
      ]
        .filter(Boolean)
        .join("\n");

      return {
        entityType: targetType,
        entityId: targetId,
        receipt,
        auditAction: `mcp.${targetType}.payment`,
        auditChanges: {
          amountCOP: { old: null, new: amountCOP },
          accountName: { old: null, new: accountName },
          occurredAt: { old: null, new: occurredAtBogota },
        },
        revalidate: targetType === "purchase" ? ["purchases", "cash"] : ["creditors", "cash"],
      };
    },
  });
}
