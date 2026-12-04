import { db } from "@/db";
import {
  cashAccounts,
  cashMovements,
  creditorMovements,
  creditors,
  customers,
  layawaySchedule,
  layaways,
  loanSchedule,
  loans,
  payerAliases,
  providers,
  purchases,
} from "@/db/schema";
import { and, asc, eq, gte, lt, or, sql } from "drizzle-orm";
import { getCashAccountsWithBalance } from "./cash-service";
import { matchCashAccountFromList } from "./agent-query-service";
import { searchCustomers, scoreCustomerCandidate } from "./customer-service";
import { normalizeSearchText } from "@/lib/search-sql";
import { bogotaDateKey } from "@/lib/credit/daily-board";

export interface MissingFieldPrompt {
  field: string;
  question: string;
  options?: string[];
}

export interface InstallmentAllocationStep {
  scheduleNumber: number;
  dueDateBogota: string;
  paymentType: "cuota" | "abono_cuota";
  amountCOP: number;
  installmentRemainingBeforeCOP: number;
}

export interface InstallmentAllocationPlan {
  steps: InstallmentAllocationStep[];
  surplusCOP: number;
  needsSurplusDecision: boolean;
  surplusQuestion: string | null;
  exceedsTotalDebt: boolean;
}

export interface OpenScheduleSlot {
  number: number;
  dueDateBogota: string;
  totalAmountCOP: number;
  paidAmountCOP: number;
  remainingCOP: number;
  status: string;
}

/**
 * Planificador puro de imputación multi-cuota (regla R-PAG-03):
 * - Nunca sobrepaga.
 * - Ordena cuotas abiertas de la más antigua/vencida hacia adelante.
 * - Si el monto cubre 1 cuota exacta → 1 paso (`cuota`, o `abono_cuota` si ya tenía abono parcial).
 * - Si el monto cubre varias cuotas → varios pasos en orden; si queda excedente
 *   parcial sobre la siguiente cuota, marca `needsSurplusDecision = true` para
 *   que el agente pregunte si aplicar el excedente a la siguiente cuota o a capital.
 */
export function planInstallmentAllocation(
  openSlots: OpenScheduleSlot[],
  amountCOP: number,
): InstallmentAllocationPlan {
  const sorted = [...openSlots]
    .filter((s) => s.remainingCOP > 0)
    .sort((a, b) => a.number - b.number);

  let remainingToAllocate = Math.round(amountCOP);
  const steps: InstallmentAllocationStep[] = [];

  for (const slot of sorted) {
    if (remainingToAllocate <= 0) break;

    if (remainingToAllocate >= slot.remainingCOP) {
      steps.push({
        scheduleNumber: slot.number,
        dueDateBogota: slot.dueDateBogota,
        paymentType: slot.paidAmountCOP > 0 ? "abono_cuota" : "cuota",
        amountCOP: slot.remainingCOP,
        installmentRemainingBeforeCOP: slot.remainingCOP,
      });
      remainingToAllocate -= slot.remainingCOP;
    } else {
      // Queda un excedente menor que esta cuota
      if (steps.length === 0) {
        // Todo el pago es un abono parcial a la primera cuota pendiente
        steps.push({
          scheduleNumber: slot.number,
          dueDateBogota: slot.dueDateBogota,
          paymentType: "abono_cuota",
          amountCOP: remainingToAllocate,
          installmentRemainingBeforeCOP: slot.remainingCOP,
        });
        remainingToAllocate = 0;
      }
      // Si ya cubrió >= 1 cuota completa y sobra dinero, lo dejamos como surplusCOP
      // para preguntar al socio (abono a la siguiente cuota vs abono a capital) per R-PAG-03.
      break;
    }
  }

  const totalOpenCOP = sorted.reduce((s, slot) => s + slot.remainingCOP, 0);
  const exceedsTotalDebt = Math.round(amountCOP) > totalOpenCOP;
  const needsSurplusDecision = remainingToAllocate > 0 && !exceedsTotalDebt;

  const nextSlot = sorted[steps.length];
  const surplusQuestion = needsSurplusDecision
    ? `Tras cubrir ${steps.length} cuota(s), sobran $${remainingToAllocate.toLocaleString("es-CO")} COP. ¿Deseas aplicar ese excedente como abono parcial a la cuota #${nextSlot?.number ?? "?"} o como abono a capital?`
    : exceedsTotalDebt
      ? `El monto ($${Math.round(amountCOP).toLocaleString("es-CO")} COP) supera el saldo total pendiente ($${totalOpenCOP.toLocaleString("es-CO")} COP). Confirma el monto correcto (R-PAG-03: sin sobrepago).`
      : null;

  return {
    steps,
    surplusCOP: remainingToAllocate,
    needsSurplusDecision,
    surplusQuestion,
    exceedsTotalDebt,
  };
}

export interface MatchPaymentInput {
  direction: "in" | "out";
  amountCOP: number;
  occurredAt?: string;
  payerName?: string;
  payerDocument?: string;
  payerPhone?: string;
  channel?: "cash" | "transfer" | "card" | "wallet";
  destinationHint?: string;
  referenceCode?: string;
}

export interface PaymentCandidate {
  candidateId: string;
  targetType: "credito" | "apartado" | "prestamo" | "purchase" | "creditor";
  targetId: string;
  counterpartyId: string;
  counterpartyName: string;
  counterpartyDocument: string | null;
  counterpartyPhone: string | null;
  confidence: number; // 0..100
  confidenceLevel: "high" | "medium" | "low";
  matchReasons: string[];
  balanceCOP: number;
  suggestedPaymentType: string;
  allocationPlan: InstallmentAllocationPlan | null;
}

export interface DuplicateSuspect {
  cashMovementId: string;
  reason: string;
  amountCOP: number;
  accountName: string;
  occurredAtBogota: string;
  referenceCode: string | null;
}

export interface MatchPaymentResult {
  direction: "in" | "out";
  amountCOP: number;
  occurredAtBogota: string | null;
  accountResolution: {
    status: "matched" | "ambiguous" | "not_found" | "missing";
    account: { id: string; name: string; type: string; bank: string | null; holderName: string | null } | null;
    options: Array<{ id: string; name: string; bank: string | null; holderName: string | null }>;
  };
  candidates: PaymentCandidate[];
  duplicateSuspects: DuplicateSuspect[];
  missing: MissingFieldPrompt[];
  warnings: string[];
}

/**
 * Encuentra movimientos potencialmente duplicados (R-PAG-05):
 * - Misma `referenceCode` (si se proporcionó), O
 * - Misma cuenta + mismo monto + mismo día calendario Bogotá.
 */
export async function findDuplicateCashMovements(params: {
  direction: "in" | "out";
  amountCOP: number;
  accountId?: string | null;
  occurredAt?: Date | null;
  referenceCode?: string | null;
}): Promise<DuplicateSuspect[]> {
  const suspects: DuplicateSuspect[] = [];
  const seen = new Set<string>();

  if (params.referenceCode?.trim()) {
    const refRows = await db
      .select({
        id: cashMovements.id,
        amount: cashMovements.amount,
        occurredAt: cashMovements.occurredAt,
        referenceCode: cashMovements.referenceCode,
        accountName: cashAccounts.name,
      })
      .from(cashMovements)
      .innerJoin(cashAccounts, eq(cashMovements.accountId, cashAccounts.id))
      .where(
        and(
          eq(cashMovements.status, "posted"),
          eq(cashMovements.referenceCode, params.referenceCode.trim()),
        ),
      )
      .limit(5);

    for (const r of refRows) {
      seen.add(r.id);
      suspects.push({
        cashMovementId: r.id,
        reason: `Referencia bancaria repetida (${params.referenceCode.trim()})`,
        amountCOP: Math.round(Number(r.amount)),
        accountName: r.accountName,
        occurredAtBogota: bogotaDateKey(new Date(r.occurredAt)),
        referenceCode: r.referenceCode,
      });
    }
  }

  if (params.accountId && params.occurredAt) {
    const dayKey = bogotaDateKey(params.occurredAt);
    // Ventana amplia de 36h alrededor del día Bogotá y filtro exacto por bogotaDateKey
    const dayStart = new Date(`${dayKey}T00:00:00-05:00`);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const sameDayRows = await db
      .select({
        id: cashMovements.id,
        amount: cashMovements.amount,
        occurredAt: cashMovements.occurredAt,
        referenceCode: cashMovements.referenceCode,
        accountName: cashAccounts.name,
      })
      .from(cashMovements)
      .innerJoin(cashAccounts, eq(cashMovements.accountId, cashAccounts.id))
      .where(
        and(
          eq(cashMovements.status, "posted"),
          eq(cashMovements.direction, params.direction),
          eq(cashMovements.accountId, params.accountId),
          gte(cashMovements.occurredAt, dayStart),
          lt(cashMovements.occurredAt, dayEnd),
        ),
      )
      .limit(20);

    for (const r of sameDayRows) {
      if (seen.has(r.id)) continue;
      if (Math.abs(Math.round(Number(r.amount)) - Math.round(params.amountCOP)) <= 1) {
        seen.add(r.id);
        suspects.push({
          cashMovementId: r.id,
          reason: `Mismo monto, cuenta y día (${dayKey})`,
          amountCOP: Math.round(Number(r.amount)),
          accountName: r.accountName,
          occurredAtBogota: bogotaDateKey(new Date(r.occurredAt)),
          referenceCode: r.referenceCode,
        });
      }
    }
  }

  return suspects;
}

export async function matchPayment(
  input: MatchPaymentInput,
): Promise<MatchPaymentResult> {
  const missing: MissingFieldPrompt[] = [];
  const warnings: string[] = [];

  if (input.amountCOP < 1000) {
    warnings.push(
      `Monto menor a $1.000 COP ($${input.amountCOP}): posible error de miles (R-GEN-01).`,
    );
  }

  let parsedDate: Date | null = null;
  let occurredAtBogota: string | null = null;
  if (input.occurredAt) {
    const candidate = /^\d{4}-\d{2}-\d{2}$/.test(input.occurredAt.trim())
      ? new Date(`${input.occurredAt.trim()}T12:00:00-05:00`)
      : new Date(input.occurredAt);
    if (!Number.isNaN(candidate.getTime())) {
      parsedDate = candidate;
      occurredAtBogota = bogotaDateKey(candidate);
    } else {
      missing.push({
        field: "occurredAt",
        question: "La fecha del pago no es válida. Indícala en formato YYYY-MM-DD.",
      });
    }
  } else {
    missing.push({
      field: "occurredAt",
      question: "¿En qué fecha real ocurrió el pago? (YYYY-MM-DD)",
    });
  }

  // 1. Resolver cuenta (R-CAJ-01)
  const { accounts } = await getCashAccountsWithBalance();
  const accMatch = matchCashAccountFromList(accounts, input.destinationHint);
  if (accMatch.status === "missing") {
    missing.push({
      field: "accountId",
      question:
        input.direction === "in"
          ? "¿A qué cuenta (banco y titular) ingresó el dinero?"
          : "¿De qué cuenta (banco y titular) salió el dinero?",
      options: accounts.map((a) => a.name),
    });
  } else if (accMatch.status === "ambiguous") {
    missing.push({
      field: "accountId",
      question: `"${input.destinationHint}" coincide con varias cuentas (R-CAJ-01). ¿Cuál es el titular exacto?`,
      options: accMatch.candidates.map((a) => a.name),
    });
  } else if (accMatch.status === "not_found") {
    missing.push({
      field: "accountId",
      question: `No encontré ninguna cuenta que coincida con "${input.destinationHint}". ¿Cuál de estas cuentas es?`,
      options: accounts.map((a) => a.name),
    });
  }

  // 2. Verificar duplicados (R-PAG-05)
  const duplicateSuspects = await findDuplicateCashMovements({
    direction: input.direction,
    amountCOP: input.amountCOP,
    accountId: accMatch.account?.id ?? null,
    occurredAt: parsedDate,
    referenceCode: input.referenceCode ?? null,
  });

  if (duplicateSuspects.length > 0) {
    warnings.push(
      `Posible duplicado detectado (R-PAG-05): ${duplicateSuspects[0].reason}.`,
    );
  }

  // 3. Buscar candidatos según dirección
  const candidates: PaymentCandidate[] = [];

  if (input.direction === "in") {
    const matchedCustomerIds = new Map<string, { score: number; reason: string }>();

    // 3a. Alias aprendidos en payer_aliases
    if (input.payerName?.trim()) {
      const normName = normalizeSearchText(input.payerName);
      const aliasRows = await db
        .select()
        .from(payerAliases)
        .where(eq(payerAliases.normalizedName, normName))
        .limit(5);
      for (const alias of aliasRows) {
        matchedCustomerIds.set(alias.customerId, {
          score: Math.min(95, alias.confidence),
          reason: `Alias conocido de pagador ("${alias.rawName}")`,
        });
      }
    }

    // 3b. Búsqueda por documento / teléfono / nombre
    const queries = [input.payerDocument, input.payerPhone, input.payerName].filter(
      (q): q is string => Boolean(q?.trim()),
    );
    for (const q of queries) {
      const found = await searchCustomers(q, 10);
      for (const cust of found) {
        const score = scoreCustomerCandidate(cust, q);
        const existing = matchedCustomerIds.get(cust.id);
        if (!existing || score > existing.score) {
          matchedCustomerIds.set(cust.id, {
            score,
            reason: `Coincidencia de cliente con "${q}" (${score}%)`,
          });
        }
      }
    }

    // 3c. Traer obligaciones activas (créditos, apartados y préstamos)
    const [activeLayaways, activeLoans] = await Promise.all([
      db
        .select({
          id: layaways.id,
          type: layaways.type,
          customerId: layaways.customerId,
          totalAmount: layaways.totalAmount,
          outstandingPrincipal: layaways.outstandingPrincipal,
          installmentAmount: layaways.installmentAmount,
          customerName: customers.name,
          customerDocument: customers.documentId,
          customerPhone: customers.phone,
        })
        .from(layaways)
        .innerJoin(customers, eq(layaways.customerId, customers.id))
        .where(eq(layaways.status, "active")),
      db
        .select({
          id: loans.id,
          customerId: loans.customerId,
          principalAmount: loans.principalAmount,
          outstandingPrincipal: loans.outstandingPrincipal,
          installmentAmount: loans.installmentAmount,
          customerName: customers.name,
          customerDocument: customers.documentId,
          customerPhone: customers.phone,
        })
        .from(loans)
        .innerJoin(customers, eq(loans.customerId, customers.id))
        .where(eq(loans.status, "active")),
    ]);

    const filterByMatched = matchedCustomerIds.size > 0;

    for (const lay of activeLayaways) {
      const custHit = matchedCustomerIds.get(lay.customerId);
      if (filterByMatched && !custHit) continue;

      if (lay.type === "credito") {
        const schedRows = await db
          .select()
          .from(layawaySchedule)
          .where(
            and(
              eq(layawaySchedule.layawayId, lay.id),
              sql`${layawaySchedule.status} <> 'pagada'`,
            ),
          )
          .orderBy(asc(layawaySchedule.number));

        const slots: OpenScheduleSlot[] = schedRows.map((s) => {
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

        const totalPending = slots.reduce((sum, s) => sum + s.remainingCOP, 0);
        const plan = planInstallmentAllocation(slots, input.amountCOP);
        const nextRemaining = slots[0]?.remainingCOP ?? 0;

        let score = custHit ? custHit.score : 30;
        const reasons: string[] = [];
        if (custHit) reasons.push(custHit.reason);

        if (nextRemaining > 0 && Math.abs(input.amountCOP - nextRemaining) <= 100) {
          score = Math.min(100, score + 25);
          reasons.push(
            `Monto coincide exactamente con cuota #${slots[0].number} ($${nextRemaining.toLocaleString("es-CO")})`,
          );
        } else if (plan.steps.length > 1 && plan.surplusCOP === 0) {
          score = Math.min(100, score + 20);
          reasons.push(`Monto cubre exactamente ${plan.steps.length} cuotas`);
        } else if (!filterByMatched) {
          continue; // sin pista de cliente ni coincidencia de monto, omitir ruido
        }

        candidates.push({
          candidateId: `credito:${lay.id}`,
          targetType: "credito",
          targetId: lay.id,
          counterpartyId: lay.customerId,
          counterpartyName: lay.customerName,
          counterpartyDocument: lay.customerDocument,
          counterpartyPhone: lay.customerPhone,
          confidence: Math.min(100, score),
          confidenceLevel: score >= 80 ? "high" : score >= 55 ? "medium" : "low",
          matchReasons: reasons,
          balanceCOP: totalPending,
          suggestedPaymentType: plan.steps[0]?.paymentType ?? "cuota",
          allocationPlan: plan,
        });
      } else {
        // Apartado sin interés
        const [paidRow] = await db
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
        const balance = Math.max(
          0,
          Math.round(Number(lay.totalAmount) - (paidRow?.total ?? 0)),
        );

        let score = custHit ? custHit.score : 30;
        const reasons: string[] = [];
        if (custHit) reasons.push(custHit.reason);

        if (Math.abs(input.amountCOP - balance) <= 100) {
          score = Math.min(100, score + 20);
          reasons.push(`Monto salda completamente el apartado ($${balance.toLocaleString("es-CO")})`);
        } else if (!filterByMatched) {
          continue;
        }

        candidates.push({
          candidateId: `apartado:${lay.id}`,
          targetType: "apartado",
          targetId: lay.id,
          counterpartyId: lay.customerId,
          counterpartyName: lay.customerName,
          counterpartyDocument: lay.customerDocument,
          counterpartyPhone: lay.customerPhone,
          confidence: Math.min(100, score),
          confidenceLevel: score >= 80 ? "high" : score >= 55 ? "medium" : "low",
          matchReasons: reasons,
          balanceCOP: balance,
          suggestedPaymentType: "abono_sin_interes",
          allocationPlan: null,
        });
      }
    }

    for (const loan of activeLoans) {
      const custHit = matchedCustomerIds.get(loan.customerId);
      if (filterByMatched && !custHit) continue;

      const schedRows = await db
        .select()
        .from(loanSchedule)
        .where(
          and(
            eq(loanSchedule.loanId, loan.id),
            sql`${loanSchedule.status} <> 'pagada'`,
          ),
        )
        .orderBy(asc(loanSchedule.number));

      const slots: OpenScheduleSlot[] = schedRows.map((s) => {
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

      const totalPending = slots.reduce((sum, s) => sum + s.remainingCOP, 0);
      const plan = planInstallmentAllocation(slots, input.amountCOP);
      const nextRemaining = slots[0]?.remainingCOP ?? 0;

      let score = custHit ? custHit.score : 30;
      const reasons: string[] = [];
      if (custHit) reasons.push(custHit.reason);

      if (nextRemaining > 0 && Math.abs(input.amountCOP - nextRemaining) <= 100) {
        score = Math.min(100, score + 25);
        reasons.push(
          `Monto coincide exactamente con cuota #${slots[0].number} del préstamo ($${nextRemaining.toLocaleString("es-CO")})`,
        );
      } else if (!filterByMatched) {
        continue;
      }

      candidates.push({
        candidateId: `prestamo:${loan.id}`,
        targetType: "prestamo",
        targetId: loan.id,
        counterpartyId: loan.customerId,
        counterpartyName: loan.customerName,
        counterpartyDocument: loan.customerDocument,
        counterpartyPhone: loan.customerPhone,
        confidence: Math.min(100, score),
        confidenceLevel: score >= 80 ? "high" : score >= 55 ? "medium" : "low",
        matchReasons: reasons,
        balanceCOP: totalPending,
        suggestedPaymentType: plan.steps[0]?.paymentType ?? "cuota",
        allocationPlan: plan,
      });
    }
  } else {
    // direction === "out": compras pendientes a proveedores + acreedores activos
    const normHint = normalizeSearchText(input.payerName ?? "");

    const [pendingPurchases, creditorRows] = await Promise.all([
      db
        .select({
          id: purchases.id,
          invoiceNumber: purchases.invoiceNumber,
          totalAmount: purchases.totalAmount,
          amountPaid: purchases.amountPaid,
          providerId: purchases.providerId,
          providerName: providers.name,
          providerPhone: providers.phone,
        })
        .from(purchases)
        .innerJoin(providers, eq(purchases.providerId, providers.id))
        .where(
          and(
            eq(purchases.status, "posted"),
            or(
              eq(purchases.paymentStatus, "pending"),
              eq(purchases.paymentStatus, "partial"),
            ),
          ),
        ),
      db
        .select({
          id: creditors.id,
          name: creditors.name,
          phone: creditors.contactPhone,
          balance: sql<number>`COALESCE(
            SUM(CASE WHEN ${creditorMovements.kind} IN ('loan','fee','interest') THEN CAST(${creditorMovements.amount} AS DECIMAL) ELSE 0 END)
            - SUM(CASE WHEN ${creditorMovements.kind} = 'payment' THEN CAST(${creditorMovements.amount} AS DECIMAL) ELSE 0 END),
            0
          )`.mapWith(Number),
        })
        .from(creditors)
        .leftJoin(creditorMovements, eq(creditorMovements.creditorId, creditors.id))
        .where(eq(creditors.isActive, true))
        .groupBy(creditors.id),
    ]);

    for (const p of pendingPurchases) {
      const pending = Math.max(
        0,
        Math.round(Number(p.totalAmount) - Number(p.amountPaid)),
      );
      if (pending <= 0) continue;

      const nameNorm = normalizeSearchText(p.providerName);
      const nameHit = normHint && nameNorm.includes(normHint);
      const amountHit = Math.abs(input.amountCOP - pending) <= 100;
      if (normHint && !nameHit && !amountHit) continue;

      let score = 40;
      const reasons: string[] = [];
      if (nameHit) {
        score += 40;
        reasons.push(`Proveedor coincide con "${input.payerName}"`);
      }
      if (amountHit) {
        score += 20;
        reasons.push(`Monto salda compra ${p.invoiceNumber ?? p.id.slice(0, 8)}`);
      }

      candidates.push({
        candidateId: `purchase:${p.id}`,
        targetType: "purchase",
        targetId: p.id,
        counterpartyId: p.providerId,
        counterpartyName: p.providerName,
        counterpartyDocument: p.invoiceNumber,
        counterpartyPhone: p.providerPhone,
        confidence: Math.min(100, score),
        confidenceLevel: score >= 80 ? "high" : score >= 55 ? "medium" : "low",
        matchReasons: reasons,
        balanceCOP: pending,
        suggestedPaymentType: "purchase_payment",
        allocationPlan: null,
      });
    }

    for (const c of creditorRows) {
      const balance = Math.max(0, Math.round(c.balance));
      if (balance <= 0) continue;

      const nameNorm = normalizeSearchText(c.name);
      const nameHit = normHint && nameNorm.includes(normHint);
      const amountHit = Math.abs(input.amountCOP - balance) <= 100;
      if (normHint && !nameHit && !amountHit) continue;

      let score = 40;
      const reasons: string[] = [];
      if (nameHit) {
        score += 40;
        reasons.push(`Acreedor coincide con "${input.payerName}"`);
      }
      if (amountHit) {
        score += 20;
        reasons.push(`Monto salda deuda con acreedor`);
      }

      candidates.push({
        candidateId: `creditor:${c.id}`,
        targetType: "creditor",
        targetId: c.id,
        counterpartyId: c.id,
        counterpartyName: c.name,
        counterpartyDocument: null,
        counterpartyPhone: c.phone,
        confidence: Math.min(100, score),
        confidenceLevel: score >= 80 ? "high" : score >= 55 ? "medium" : "low",
        matchReasons: reasons,
        balanceCOP: balance,
        suggestedPaymentType: "creditor_payment",
        allocationPlan: null,
      });
    }
  }

  candidates.sort((a, b) => b.confidence - a.confidence);

  if (candidates.length === 0) {
    missing.push({
      field: "targetId",
      question:
        input.direction === "in"
          ? "No encontré créditos, apartados o préstamos activos para ese pagador. ¿A qué cliente corresponde el pago?"
          : "No encontré compras pendientes ni acreedores para ese beneficiario. ¿A qué proveedor o acreedor corresponde el pago?",
    });
  } else if (
    candidates.length > 1 &&
    candidates[0].confidence - candidates[1].confidence < 15
  ) {
    missing.push({
      field: "candidateId",
      question: "Hay varios candidatos posibles con confianza similar. ¿A cuál aplica este pago?",
      options: candidates
        .slice(0, 5)
        .map(
          (c) =>
            `${c.candidateId} — ${c.counterpartyName} (saldo $${c.balanceCOP.toLocaleString("es-CO")})`,
        ),
    });
  }

  const topPlan = candidates[0]?.allocationPlan;
  if (topPlan?.needsSurplusDecision && topPlan.surplusQuestion) {
    missing.push({
      field: "surplusStrategy",
      question: topPlan.surplusQuestion,
      options: ["abono_cuota", "abono_capital_reduce_term", "abono_capital_reduce_installment"],
    });
  }

  return {
    direction: input.direction,
    amountCOP: Math.round(input.amountCOP),
    occurredAtBogota,
    accountResolution: {
      status: accMatch.status,
      account: accMatch.account
        ? {
            id: accMatch.account.id,
            name: accMatch.account.name,
            type: accMatch.account.type,
            bank: accMatch.account.bank,
            holderName: accMatch.account.holderName,
          }
        : null,
      options: accMatch.candidates.map((a) => ({
        id: a.id,
        name: a.name,
        bank: a.bank,
        holderName: a.holderName,
      })),
    },
    candidates: candidates.slice(0, 8),
    duplicateSuspects,
    missing,
    warnings,
  };
}
