import { db } from "@/db";
import {
  inventoryMovements,
  productItems,
  products,
} from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import {
  computeTargetFingerprint,
  evaluateConfirmationWithPolicy,
  registerDraftCommitExecutor,
  upsertAgentDraft,
  type DraftCommitResult,
  type DraftMissingItem,
  type PrepareDraftResponse,
  type RuleCheckItem,
} from "./agent-draft-service";
import { getCashAccountsWithBalance } from "./cash-service";
import { matchCashAccountFromList } from "./agent-query-service";
import { resolveItemCost } from "./inventory-service";
import { processSale } from "./pos-service";
import { createLayaway } from "./layaway-service";
import { createCustomer, getCustomerById, searchCustomers } from "./customer-service";
import { executeTradeInSale, type TradeInDeviceInput } from "./trade-in-service";
import { getCreditPolicies } from "./policy-service";
import { simulateCredit } from "@/lib/credit/simulator";
import { validateUsedDeviceChecklist } from "@/lib/business-rules/used-device-checklist";
import { getNextFictitiousCustomerDoc } from "@/lib/fictitious-documents";
import { bogotaDateKey } from "@/lib/credit/daily-board";
import { formatBogotaHumanDate, parseBogotaIsoDate } from "@/mcp/sanitize";
import type { PaymentMethod } from "@/constants/payment-methods";
import type { McpActor } from "@/mcp/actor";
import type { DbExecutor } from "./service-context";

const DISALLOWED_FAKE_DOC_PATTERN = /^(12345678|0000+|1111+|test|sin[-_ ]?doc|n\/a)$/i;

function fmtCOP(amount: number): string {
  return `$${Math.round(amount).toLocaleString("es-CO")} COP`;
}

function defaultMethodForAccountType(type: string): PaymentMethod {
  if (type === "cash") return "cash";
  if (type === "wallet") return "wallet";
  if (type === "card_processor") return "card";
  return "transfer";
}

interface SaleItemInput {
  productId?: string;
  productItemId?: string;
  serialNumber?: string;
  quantity: number;
  unitPriceCOP: number;
}

interface ResolvedSaleLine {
  productId: string;
  productItemId: string | null;
  productName: string;
  serialNumber: string | null;
  isSerialized: boolean;
  quantity: number;
  unitPriceCOP: number;
  unitCostCOP: number;
}

async function resolveAndValidateSaleLines(
  executor: DbExecutor,
  items: SaleItemInput[],
): Promise<{
  resolved: ResolvedSaleLine[];
  checks: RuleCheckItem[];
  missing: DraftMissingItem[];
  blocked: boolean;
}> {
  const resolved: ResolvedSaleLine[] = [];
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];
  let blocked = false;

  for (const [idx, item] of items.entries()) {
    let unitRow: typeof productItems.$inferSelect | null = null;
    let prodRow: typeof products.$inferSelect | null = null;

    if (item.productItemId) {
      const [u] = await executor
        .select()
        .from(productItems)
        .where(eq(productItems.id, item.productItemId))
        .limit(1);
      unitRow = u ?? null;
    } else if (item.serialNumber?.trim()) {
      const [u] = await executor
        .select()
        .from(productItems)
        .where(eq(productItems.serialNumber, item.serialNumber.trim()))
        .limit(1);
      unitRow = u ?? null;
    }

    const targetProductId = unitRow?.productId ?? item.productId;
    if (targetProductId) {
      const [p] = await executor
        .select()
        .from(products)
        .where(eq(products.id, targetProductId))
        .limit(1);
      prodRow = p ?? null;
    }

    if (!prodRow) {
      blocked = true;
      checks.push({
        rule: "R-VEN-02",
        result: "fail",
        detail: `Ítem #${idx + 1}: no se encontró el producto o serial en inventario.`,
      });
      continue;
    }

    if (prodRow.isSerialized) {
      if (!unitRow) {
        missing.push({
          field: `items[${idx}].serialNumber`,
          question: `"${prodRow.name}" es serializado: indica el \`productItemId\` o \`serialNumber\`/IMEI exacto de la unidad.`,
        });
        continue;
      }
      if (item.quantity !== 1) {
        blocked = true;
        checks.push({
          rule: "R-INV-02",
          result: "fail",
          detail: `"${prodRow.name}" es serializado: la cantidad por línea debe ser 1.`,
        });
        continue;
      }
      if (unitRow.status !== "available") {
        blocked = true;
        checks.push({
          rule: "R-VEN-02",
          result: "fail",
          detail: `La unidad ${unitRow.serialNumber ?? unitRow.id} no está disponible (estado actual: ${unitRow.status}).`,
        });
        continue;
      }
      checks.push({
        rule: "R-VEN-02",
        result: "pass",
        detail: `Unidad ${unitRow.serialNumber ?? unitRow.id} disponible.`,
      });

      const unitCost = Math.round(
        await resolveItemCost(unitRow.id, prodRow.id, executor as unknown as typeof db),
      );
      if (item.unitPriceCOP < unitCost) {
        blocked = true;
        checks.push({
          rule: "R-VEN-01",
          result: "fail",
          detail: `Precio (${fmtCOP(item.unitPriceCOP)}) por debajo del costo (${fmtCOP(unitCost)}) en "${prodRow.name}". Prohibido vender bajo costo.`,
        });
        continue;
      }
      checks.push({
        rule: "R-VEN-01",
        result: "pass",
        detail: `"${prodRow.name}": precio ${fmtCOP(item.unitPriceCOP)} ≥ costo ${fmtCOP(unitCost)}.`,
      });

      resolved.push({
        productId: prodRow.id,
        productItemId: unitRow.id,
        productName: prodRow.name,
        serialNumber: unitRow.serialNumber,
        isSerialized: true,
        quantity: 1,
        unitPriceCOP: Math.round(item.unitPriceCOP),
        unitCostCOP: unitCost,
      });
    } else {
      // No serializado
      const [stockRow] = await executor
        .select({
          total: sql<number>`COALESCE(SUM(CASE WHEN ${inventoryMovements.type} = 'IN' THEN ${inventoryMovements.quantity} ELSE -${inventoryMovements.quantity} END), 0)`.mapWith(
            Number,
          ),
        })
        .from(inventoryMovements)
        .where(eq(inventoryMovements.productId, prodRow.id));

      const available = stockRow?.total ?? 0;
      if (available < item.quantity) {
        blocked = true;
        checks.push({
          rule: "R-VEN-02",
          result: "fail",
          detail: `Stock insuficiente para "${prodRow.name}" (disponible: ${available}, solicitado: ${item.quantity}).`,
        });
        continue;
      }

      const avgCost = Math.round(
        await resolveItemCost(null, prodRow.id, executor as unknown as typeof db),
      );
      if (item.unitPriceCOP < avgCost) {
        blocked = true;
        checks.push({
          rule: "R-VEN-01",
          result: "fail",
          detail: `Precio (${fmtCOP(item.unitPriceCOP)}) por debajo del costo promedio (${fmtCOP(avgCost)}) en "${prodRow.name}".`,
        });
        continue;
      }

      resolved.push({
        productId: prodRow.id,
        productItemId: null,
        productName: prodRow.name,
        serialNumber: null,
        isSerialized: false,
        quantity: item.quantity,
        unitPriceCOP: Math.round(item.unitPriceCOP),
        unitCostCOP: avgCost,
      });
    }
  }

  return { resolved, checks, missing, blocked };
}

async function resolveCustomerSpec(input: {
  customerId?: string;
  customerName?: string;
  customerDocument?: string;
  customerPhone?: string;
  required: boolean;
}): Promise<{
  customer: {
    id: string | null;
    name: string;
    documentId: string | null;
    phone: string | null;
    isNew: boolean;
    useFictitiousDoc: boolean;
  } | null;
  checks: RuleCheckItem[];
  missing: DraftMissingItem[];
  blocked: boolean;
}> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];
  let blocked = false;

  if (input.customerDocument?.trim() && DISALLOWED_FAKE_DOC_PATTERN.test(input.customerDocument.trim())) {
    blocked = true;
    checks.push({
      rule: "R-VEN-04",
      result: "fail",
      detail: `Documento inválido ("${input.customerDocument}"). Si el cliente no entrega cédula, omite \`customerDocument\` para asignar FIC-XXXXXX automáticamente.`,
    });
    return { customer: null, checks, missing, blocked };
  }

  if (input.customerId) {
    const existing = await getCustomerById(input.customerId);
    if (!existing) {
      blocked = true;
      checks.push({
        rule: "R-VEN-04",
        result: "fail",
        detail: `Cliente con ID ${input.customerId} no existe.`,
      });
      return { customer: null, checks, missing, blocked };
    }
    return {
      customer: {
        id: existing.id,
        name: existing.name,
        documentId: existing.documentId,
        phone: existing.phone,
        isNew: false,
        useFictitiousDoc: false,
      },
      checks,
      missing,
      blocked,
    };
  }

  if (input.customerDocument?.trim() || input.customerName?.trim()) {
    const query = input.customerDocument?.trim() || input.customerName!.trim();
    const matches = await searchCustomers(query, 5);
    const exactMatch = matches.find(
      (c) =>
        (input.customerDocument &&
          c.documentId?.toLowerCase() === input.customerDocument.trim().toLowerCase()) ||
        (input.customerName &&
          c.name.trim().toLowerCase() === input.customerName.trim().toLowerCase()),
    );
    if (exactMatch) {
      return {
        customer: {
          id: exactMatch.id,
          name: exactMatch.name,
          documentId: exactMatch.documentId,
          phone: exactMatch.phone,
          isNew: false,
          useFictitiousDoc: false,
        },
        checks,
        missing,
        blocked,
      };
    }

    const name = input.customerName?.trim() || `Cliente ${input.customerDocument?.trim()}`;
    const useFictitiousDoc = !input.customerDocument?.trim();
    checks.push({
      rule: "R-VEN-04",
      result: "info",
      detail: useFictitiousDoc
        ? `Se creará cliente nuevo "${name}" con documento provisional FIC-XXXXXX asignado por el servidor.`
        : `Se creará cliente nuevo "${name}" (doc: ${input.customerDocument!.trim()}).`,
    });

    return {
      customer: {
        id: null,
        name,
        documentId: input.customerDocument?.trim() || null,
        phone: input.customerPhone?.trim() || null,
        isNew: true,
        useFictitiousDoc,
      },
      checks,
      missing,
      blocked,
    };
  }

  if (input.required) {
    missing.push({
      field: "customerName",
      question: "Indica el cliente (customerId o customerName; si no tiene cédula se asigna FIC-XXXXXX).",
    });
    return { customer: null, checks, missing, blocked };
  }

  // Venta mostrador rápida sin cliente explícito: crear cliente FIC-XXXXXX
  checks.push({
    rule: "R-VEN-04",
    result: "info",
    detail: "Venta sin cliente identificado: se asignará cliente provisional FIC-XXXXXX.",
  });
  return {
    customer: {
      id: null,
      name: "Cliente mostrador (FIC)",
      documentId: null,
      phone: null,
      isNew: true,
      useFictitiousDoc: true,
    },
    checks,
    missing,
    blocked,
  };
}

// ── 1. PREPARE SALE (contado o con parte de pago) ───────────────────

export interface PrepareSaleInput {
  draftId?: string;
  items: SaleItemInput[];
  customerId?: string;
  customerName?: string;
  customerDocument?: string;
  customerPhone?: string;
  payments: Array<{
    accountId?: string;
    accountHint?: string;
    amountCOP: number;
    method?: PaymentMethod;
    referenceCode?: string;
    notes?: string;
  }>;
  tradeIn?: TradeInDeviceInput;
  occurredAt?: string;
}

export async function prepareSaleDraft(
  input: PrepareSaleInput,
  actor: McpActor,
): Promise<PrepareDraftResponse> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];
  const createsNewEntity: string[] = [];
  let blocked = false;

  checks.push({
    rule: "R-VEN-07",
    result: "pass",
    detail: `Vendedor asignado desde sesión autenticada: ${actor.name}.`,
  });

  const occurredAtDate = input.occurredAt
    ? parseBogotaIsoDate(input.occurredAt)
    : new Date();
  if (!occurredAtDate) {
    missing.push({
      field: "occurredAt",
      question: "Indica una fecha válida en formato YYYY-MM-DD.",
    });
  }

  // 1. Validar líneas de venta (R-VEN-01, R-VEN-02)
  const linesRes = await resolveAndValidateSaleLines(db, input.items ?? []);
  checks.push(...linesRes.checks);
  missing.push(...linesRes.missing);
  if (linesRes.blocked) blocked = true;

  const totalAmountCOP = linesRes.resolved.reduce(
    (sum, l) => sum + l.unitPriceCOP * l.quantity,
    0,
  );

  // 2. Cliente (R-VEN-04)
  const custRes = await resolveCustomerSpec({
    customerId: input.customerId,
    customerName: input.customerName,
    customerDocument: input.customerDocument,
    customerPhone: input.customerPhone,
    required: Boolean(input.tradeIn),
  });
  checks.push(...custRes.checks);
  missing.push(...custRes.missing);
  if (custRes.blocked) blocked = true;
  if (custRes.customer?.isNew) {
    createsNewEntity.push(`cliente "${custRes.customer.name}"`);
  }

  // 3. Parte de pago (R-VEN-06 + R-COM-06)
  if (input.tradeIn) {
    const checkRes = validateUsedDeviceChecklist(input.tradeIn.checklist);
    if (!checkRes.approved) {
      blocked = true;
      checks.push({
        rule: "R-COM-06",
        result: "fail",
        detail: `Parte de pago rechazada: ${checkRes.summary}`,
      });
    } else {
      checks.push({
        rule: "R-COM-06",
        result: "pass",
        detail: `Checklist parte de pago aprobado: ${checkRes.summary}`,
      });
    }
    if (input.tradeIn.newProduct) {
      createsNewEntity.push(`producto "${input.tradeIn.newProduct.name}"`);
    }
    if (!input.tradeIn.productId && !input.tradeIn.newProduct) {
      missing.push({
        field: "tradeIn.productId",
        question: "Indica el `productId` o `newProduct` del equipo recibido como parte de pago.",
      });
    }
  }

  // 4. Pagos (R-VEN-03, R-CAJ-01)
  const { accounts } = await getCashAccountsWithBalance();
  const resolvedPayments: Array<{
    accountId: string;
    accountName: string;
    method: PaymentMethod;
    amountCOP: number;
    referenceCode?: string;
    notes?: string;
  }> = [];

  for (const [idx, pay] of (input.payments ?? []).entries()) {
    const match = matchCashAccountFromList(accounts, pay.accountId ?? pay.accountHint);
    if (match.status !== "matched" || !match.account) {
      missing.push({
        field: `payments[${idx}].accountId`,
        question:
          match.status === "ambiguous"
            ? `Pago #${idx + 1}: "${pay.accountHint}" es ambiguo (R-CAJ-01). Elige la cuenta con titular:`
            : `Pago #${idx + 1}: ¿a qué cuenta ingresan los ${fmtCOP(pay.amountCOP)}?`,
        options: match.candidates.map((a) => a.name),
      });
      continue;
    }
    resolvedPayments.push({
      accountId: match.account.id,
      accountName: match.account.name,
      method: pay.method ?? defaultMethodForAccountType(match.account.type),
      amountCOP: Math.round(pay.amountCOP),
      referenceCode: pay.referenceCode?.trim() || undefined,
      notes: pay.notes?.trim() || undefined,
    });
  }

  const realPaymentsSum = resolvedPayments.reduce((s, p) => s + p.amountCOP, 0);
  const tradeInValue = input.tradeIn ? Math.round(input.tradeIn.valueCOP) : 0;

  if (
    linesRes.resolved.length > 0 &&
    missing.filter((m) => m.field.startsWith("payments")).length === 0
  ) {
    if (Math.abs(realPaymentsSum + tradeInValue - totalAmountCOP) > 0.01) {
      blocked = true;
      checks.push({
        rule: "R-VEN-03",
        result: "fail",
        detail: `La suma de pagos (${fmtCOP(realPaymentsSum)}${tradeInValue > 0 ? ` + parte de pago ${fmtCOP(tradeInValue)}` : ""}) no iguala el total de la venta (${fmtCOP(totalAmountCOP)}).`,
      });
    } else {
      checks.push({
        rule: "R-VEN-03",
        result: "pass",
        detail: `Pagos cuadran exactamente con el total (${fmtCOP(totalAmountCOP)}).`,
      });
    }
  }

  if (blocked) {
    return {
      status: "blocked",
      draftId: null,
      kind: "sale",
      missing,
      resolved: { totalAmountCOP },
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  const isReady =
    missing.length === 0 &&
    linesRes.resolved.length > 0 &&
    Boolean(custRes.customer) &&
    Boolean(occurredAtDate) &&
    (resolvedPayments.length > 0 || tradeInValue > 0);

  const effDate = occurredAtDate ?? new Date();
  const occurredAtKey = bogotaDateKey(effDate);
  const occurredAtHuman = formatBogotaHumanDate(effDate);

  const escalation = await evaluateConfirmationWithPolicy({
    amountCOP: totalAmountCOP,
    occurredAt: effDate,
    createsNewEntity,
  });

  const primaryAccountName =
    resolvedPayments.length === 1
      ? resolvedPayments[0].accountName
      : resolvedPayments.length > 1
        ? resolvedPayments.map((p) => p.accountName).join(" + ")
        : null;

  const resolvedPayload: Record<string, unknown> = {
    items: linesRes.resolved,
    totalAmountCOP,
    customer: custRes.customer,
    payments: resolvedPayments,
    tradeIn: input.tradeIn ?? null,
    occurredAtBogota: occurredAtKey,
    occurredAtIso: effDate.toISOString(),
  };

  const preview =
    isReady && custRes.customer
      ? {
          summary: `Registrar venta a ${custRes.customer.name} por ${fmtCOP(totalAmountCOP)}${tradeInValue > 0 ? ` (incluye parte de pago por ${fmtCOP(tradeInValue)})` : ""} el ${occurredAtHuman} (${occurredAtKey}).`,
          effects: [
            ...linesRes.resolved.map(
              (l) =>
                `Salida inventario: ${l.quantity}× ${l.productName}${l.serialNumber ? ` (${l.serialNumber})` : ""} a ${fmtCOP(l.unitPriceCOP)}`,
            ),
            ...resolvedPayments.map(
              (p) => `Ingreso caja: +${fmtCOP(p.amountCOP)} en ${p.accountName} (${p.method})`,
            ),
            ...(tradeInValue > 0
              ? [
                  `Compra parte de pago atómica: equipo usado recibido a ${fmtCOP(tradeInValue)} (factura FIC-XXXXXXX)`,
                ]
              : []),
          ],
          occurredAtHuman,
        }
      : null;

  const expectedSummary =
    isReady && custRes.customer
      ? {
          amountCOP: totalAmountCOP,
          counterpartyName: custRes.customer.name,
          accountName: primaryAccountName,
          occurredAt: occurredAtKey,
        }
      : null;

  const fingerprint = computeTargetFingerprint({
    kind: "sale",
    itemIds: linesRes.resolved.map((l) => l.productItemId ?? l.productId).sort(),
    totalAmountCOP,
  });

  const saved = await upsertAgentDraft({
    draftId: input.draftId,
    kind: "sale",
    status: isReady ? "ready" : "needs_info",
    actor,
    inputPayload: input as unknown as Record<string, unknown>,
    resolvedPayload,
    previewPayload: preview,
    checksPayload: checks,
    missingPayload: missing,
    targetFingerprint: fingerprint,
    expectedSummary,
    requiresUserConfirmation: escalation.requiresUserConfirmation,
    confirmationReasons: escalation.reasons,
  });

  return {
    status: isReady ? "ready" : "needs_info",
    draftId: saved.id,
    kind: "sale",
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

// ── 2. PREPARE LAYAWAY (crédito o apartado sin interés) ─────────────

export interface PrepareLayawayInput {
  draftId?: string;
  type: "credito" | "sin_interes";
  items: SaleItemInput[];
  customerId?: string;
  customerName?: string;
  customerDocument?: string;
  customerPhone?: string;
  initialDepositCOP: number;
  termMonths?: number;
  targetInstallmentCOP?: number;
  /** Si el cliente intenta enviar una tasa distinta a la política → bloqueado (R-CRE-02). */
  requestedMonthlyRate?: number;
  accountId?: string;
  accountHint?: string;
  paymentMethod?: PaymentMethod;
  referenceCode?: string;
  occurredAt?: string;
  expiresAt?: string;
}

export async function prepareLayawayDraft(
  input: PrepareLayawayInput,
  actor: McpActor,
): Promise<PrepareDraftResponse> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];
  const createsNewEntity: string[] = [];
  let blocked = false;

  const policy = await getCreditPolicies();
  const occurredAtDate = input.occurredAt
    ? parseBogotaIsoDate(input.occurredAt)
    : new Date();
  if (!occurredAtDate) {
    missing.push({
      field: "occurredAt",
      question: "Indica una fecha de inicio válida (YYYY-MM-DD).",
    });
  }

  // 1. Validar líneas (R-VEN-01, R-VEN-02)
  const linesRes = await resolveAndValidateSaleLines(db, input.items ?? []);
  checks.push(...linesRes.checks);
  missing.push(...linesRes.missing);
  if (linesRes.blocked) blocked = true;

  const totalAmountCOP = linesRes.resolved.reduce(
    (sum, l) => sum + l.unitPriceCOP * l.quantity,
    0,
  );

  // 2. Cliente obligatorio (R-CRE-06, R-VEN-04)
  const custRes = await resolveCustomerSpec({
    customerId: input.customerId,
    customerName: input.customerName,
    customerDocument: input.customerDocument,
    customerPhone: input.customerPhone,
    required: true,
  });
  checks.push(...custRes.checks);
  missing.push(...custRes.missing);
  if (custRes.blocked) blocked = true;
  if (custRes.customer?.isNew) {
    createsNewEntity.push(`cliente "${custRes.customer.name}"`);
  }

  // 3. Cuota inicial y cuenta (R-CRE-05, R-CAJ-01)
  const initialDepositCOP = Math.round(input.initialDepositCOP ?? 0);
  if (initialDepositCOP < 0 || (totalAmountCOP > 0 && initialDepositCOP >= totalAmountCOP)) {
    blocked = true;
    checks.push({
      rule: "R-CRE-05",
      result: "fail",
      detail: `La cuota inicial (${fmtCOP(initialDepositCOP)}) debe ser ≥ 0 y menor al precio total (${fmtCOP(totalAmountCOP)}).`,
    });
  } else {
    checks.push({
      rule: "R-CRE-05",
      result: "pass",
      detail: `Cuota inicial válida: ${fmtCOP(initialDepositCOP)}.`,
    });
  }

  let resolvedAccount: { id: string; name: string; type: string } | null = null;
  if (initialDepositCOP > 0) {
    const { accounts } = await getCashAccountsWithBalance();
    const accMatch = matchCashAccountFromList(
      accounts,
      input.accountId ?? input.accountHint,
    );
    if (accMatch.status !== "matched" || !accMatch.account) {
      missing.push({
        field: "accountId",
        question:
          accMatch.status === "ambiguous"
            ? `"${input.accountHint}" es ambiguo (R-CAJ-01). Elige la cuenta con titular:`
            : `¿A qué cuenta ingresa la cuota inicial de ${fmtCOP(initialDepositCOP)}?`,
        options: accMatch.candidates.map((a) => a.name),
      });
    } else {
      resolvedAccount = {
        id: accMatch.account.id,
        name: accMatch.account.name,
        type: accMatch.account.type,
      };
    }
  }

  // 4. Reglas exclusivas de crédito (R-CRE-01 a R-CRE-04)
  let simulation: ReturnType<typeof simulateCredit> | null = null;
  let resolvedTermMonths: number | null = null;

  if (input.type === "credito") {
    if (
      input.requestedMonthlyRate !== undefined &&
      Math.abs(input.requestedMonthlyRate - policy.monthlyRate) > 0.0001
    ) {
      blocked = true;
      checks.push({
        rule: "R-CRE-02",
        result: "fail",
        detail: `La tasa mensual es fija por política (${(policy.monthlyRate * 100).toFixed(2)}%). El agente no puede negociar una tasa distinta (${(input.requestedMonthlyRate * 100).toFixed(2)}%).`,
      });
    } else {
      checks.push({
        rule: "R-CRE-02",
        result: "pass",
        detail: `Tasa mensual fija de política aplicada: ${(policy.monthlyRate * 100).toFixed(2)}%.`,
      });
    }

    if (input.termMonths === undefined && input.targetInstallmentCOP === undefined) {
      missing.push({
        field: "termMonths",
        question: `¿A cuántos meses es el crédito? (R-CRE-04: entre 1 y ${policy.maxTermMonths} meses; sugerido ${policy.defaultTermMonths}).`,
      });
    } else if (totalAmountCOP > 0 && initialDepositCOP < totalAmountCOP) {
      try {
        simulation = simulateCredit({
          priceCOP: totalAmountCOP,
          downPaymentCOP: initialDepositCOP,
          termMonths: input.termMonths,
          targetInstallmentCOP: input.targetInstallmentCOP,
          monthlyRate: policy.monthlyRate,
          defaultTermMonths: policy.defaultTermMonths,
          maxTermMonths: policy.maxTermMonths,
          startDate: occurredAtDate ?? new Date(),
        });
        resolvedTermMonths = simulation.termMonths;
        checks.push({
          rule: "R-CRE-01",
          result: "pass",
          detail: `Capital financiado P = ${fmtCOP(simulation.principalCOP)} (precio contado ${fmtCOP(totalAmountCOP)} − inicial ${fmtCOP(initialDepositCOP)}).`,
        });
        checks.push({
          rule: "R-CRE-03",
          result: "pass",
          detail: `Sistema francés: ${simulation.termMonths} cuotas de ${fmtCOP(simulation.installmentCOP)} (intereses totales ${fmtCOP(simulation.totalInterestCOP)}).`,
        });
      } catch (err) {
        blocked = true;
        checks.push({
          rule: "R-CRE-04",
          result: "fail",
          detail: err instanceof Error ? err.message : "Parámetros de crédito inválidos.",
        });
      }
    }
  }

  if (blocked) {
    return {
      status: "blocked",
      draftId: null,
      kind: "layaway",
      missing,
      resolved: { totalAmountCOP },
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  const effDate = occurredAtDate ?? new Date();
  const occurredAtKey = bogotaDateKey(effDate);
  const occurredAtHuman = formatBogotaHumanDate(effDate);

  let expiresAtDate: Date;
  if (input.expiresAt && parseBogotaIsoDate(input.expiresAt)) {
    expiresAtDate = parseBogotaIsoDate(input.expiresAt)!;
  } else if (input.type === "credito" && simulation) {
    expiresAtDate = simulation.schedule[simulation.schedule.length - 1].dueDate;
  } else {
    expiresAtDate = new Date(
      effDate.getTime() + policy.expiresInDays * 24 * 60 * 60 * 1000,
    );
  }

  const isReady =
    missing.length === 0 &&
    linesRes.resolved.length > 0 &&
    Boolean(custRes.customer) &&
    (input.type === "sin_interes" || Boolean(simulation));

  const escalation = await evaluateConfirmationWithPolicy({
    amountCOP: totalAmountCOP,
    occurredAt: effDate,
    createsNewEntity,
  });

  const paymentMethod: PaymentMethod =
    input.paymentMethod ??
    (resolvedAccount ? defaultMethodForAccountType(resolvedAccount.type) : "cash");

  const resolvedPayload: Record<string, unknown> = {
    type: input.type,
    items: linesRes.resolved,
    totalAmountCOP,
    initialDepositCOP,
    customer: custRes.customer,
    monthlyRate: input.type === "credito" ? policy.monthlyRate : null,
    termMonths: resolvedTermMonths,
    installmentCOP: simulation?.installmentCOP ?? null,
    totalInterestCOP: simulation?.totalInterestCOP ?? null,
    accountId: resolvedAccount?.id ?? null,
    accountName: resolvedAccount?.name ?? null,
    paymentMethod,
    referenceCode: input.referenceCode?.trim() || null,
    occurredAtBogota: occurredAtKey,
    occurredAtIso: effDate.toISOString(),
    expiresAtIso: expiresAtDate.toISOString(),
  };

  const preview =
    isReady && custRes.customer
      ? {
          summary:
            input.type === "credito" && simulation
              ? `Crear crédito para ${custRes.customer.name} por ${fmtCOP(totalAmountCOP)} (inicial ${fmtCOP(initialDepositCOP)}, capital ${fmtCOP(simulation.principalCOP)}, ${simulation.termMonths} cuotas de ${fmtCOP(simulation.installmentCOP)} al ${(policy.monthlyRate * 100).toFixed(0)}%) el ${occurredAtHuman}.`
              : `Crear apartado sin interés para ${custRes.customer.name} por ${fmtCOP(totalAmountCOP)} (abono inicial ${fmtCOP(initialDepositCOP)}) el ${occurredAtHuman}.`,
          effects: [
            ...linesRes.resolved.map(
              (l) => `Reservar inventario: ${l.quantity}× ${l.productName}${l.serialNumber ? ` (${l.serialNumber})` : ""}`,
            ),
            ...(initialDepositCOP > 0 && resolvedAccount
              ? [`Ingreso cuota inicial: +${fmtCOP(initialDepositCOP)} en ${resolvedAccount.name}`]
              : ["Sin abono inicial (sin movimiento de caja)"]),
            ...(simulation
              ? [
                  `Cronograma francés generado: ${simulation.termMonths} cuotas, intereses totales ${fmtCOP(simulation.totalInterestCOP)}`,
                ]
              : []),
          ],
          occurredAtHuman,
        }
      : null;

  const expectedSummary =
    isReady && custRes.customer
      ? {
          amountCOP: totalAmountCOP,
          counterpartyName: custRes.customer.name,
          accountName: resolvedAccount?.name ?? null,
          occurredAt: occurredAtKey,
        }
      : null;

  const fingerprint = computeTargetFingerprint({
    kind: "layaway",
    itemIds: linesRes.resolved.map((l) => l.productItemId ?? l.productId).sort(),
    totalAmountCOP,
  });

  const saved = await upsertAgentDraft({
    draftId: input.draftId,
    kind: "layaway",
    status: isReady ? "ready" : "needs_info",
    actor,
    inputPayload: input as unknown as Record<string, unknown>,
    resolvedPayload,
    previewPayload: preview,
    checksPayload: checks,
    missingPayload: missing,
    targetFingerprint: fingerprint,
    expectedSummary,
    requiresUserConfirmation: escalation.requiresUserConfirmation,
    confirmationReasons: escalation.reasons,
  });

  return {
    status: isReady ? "ready" : "needs_info",
    draftId: saved.id,
    kind: "layaway",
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

// ── Commit Executors (Stage 7) ──────────────────────────────────────

let stage7Registered = false;

export function registerSalesCommitExecutors(): void {
  if (stage7Registered) return;
  stage7Registered = true;

  // 1. Sale executor (normal or trade-in)
  registerDraftCommitExecutor("sale", {
    verifyBeforeCommit: async (tx, draft) => {
      const r = draft.resolvedPayload as { items: ResolvedSaleLine[] };
      for (const line of r.items) {
        if (line.isSerialized && line.productItemId) {
          const [unit] = await tx
            .select({ status: productItems.status, serial: productItems.serialNumber })
            .from(productItems)
            .where(eq(productItems.id, line.productItemId))
            .limit(1);
          if (!unit || unit.status !== "available") {
            return {
              ok: false,
              stale: true,
              reason: `La unidad ${unit?.serial ?? line.productItemId} ya no está disponible.`,
            };
          }
        }
      }
      return { ok: true };
    },
    execute: async (tx, draft, ctx): Promise<DraftCommitResult> => {
      const r = draft.resolvedPayload as {
        items: ResolvedSaleLine[];
        totalAmountCOP: number;
        customer: {
          id: string | null;
          name: string;
          documentId: string | null;
          phone: string | null;
          isNew: boolean;
          useFictitiousDoc: boolean;
        };
        payments: Array<{
          accountId: string;
          accountName: string;
          method: PaymentMethod;
          amountCOP: number;
          referenceCode?: string;
          notes?: string;
        }>;
        tradeIn: TradeInDeviceInput | null;
        occurredAtBogota: string;
      };

      // Resolver o crear cliente (con FIC-XXXXXX si falta documento, R-VEN-04)
      let customerId = r.customer.id;
      let customerName = r.customer.name;
      if (!customerId) {
        const docId =
          r.customer.documentId || (await getNextFictitiousCustomerDoc(tx));
        if (customerName === "Cliente mostrador (FIC)") {
          customerName = `Cliente ${docId}`;
        }
        const created = await createCustomer(
          {
            documentId: docId,
            name: customerName,
            phone: r.customer.phone ?? docId,
            email: "",
          },
          ctx,
        );
        customerId = created.id;
      }

      const saleItems = r.items.map((l) => ({
        productId: l.productId,
        productItemId: l.productItemId,
        price: l.unitPriceCOP,
        quantity: l.quantity,
        isSerialized: l.isSerialized,
        unitCost: l.unitCostCOP,
      }));

      const salePayments = r.payments.map((p) => ({
        accountId: p.accountId,
        method: p.method,
        amount: p.amountCOP,
        referenceCode: p.referenceCode,
        notes: p.notes,
      }));

      if (r.tradeIn) {
        const settlementAccountId = r.payments[0]?.accountId;
        if (!settlementAccountId) {
          throw new Error(
            "Se requiere al menos una cuenta de pago para liquidar la parte de pago.",
          );
        }
        const res = await executeTradeInSale(
          {
            items: saleItems,
            totalAmountCOP: r.totalAmountCOP,
            customerId,
            customerName,
            userId: ctx.actor!.userId,
            realPayments: salePayments,
            tradeIn: r.tradeIn,
            settlementAccountId,
            idempotencyKey: draft.id,
          },
          ctx,
        );

        const receipt = [
          `Venta con parte de pago registrada`,
          `Cliente: ${customerName}`,
          `Total venta: ${fmtCOP(r.totalAmountCOP)}`,
          `Dinero real recibido: ${fmtCOP(res.netCashInCOP)}`,
          `Parte de pago: ${fmtCOP(r.tradeIn.valueCOP)} (compra ${res.tradeInInvoiceNumber}, serial ${res.tradeInSerial})`,
          `Fecha: ${formatBogotaHumanDate(r.occurredAtBogota)} (${r.occurredAtBogota})`,
        ].join("\n");

        return {
          entityType: "sale",
          entityId: res.saleId,
          receipt,
          auditAction: "mcp.sale.trade_in",
          auditChanges: {
            totalAmountCOP: { old: null, new: r.totalAmountCOP },
            tradeInPurchaseId: { old: null, new: res.tradeInPurchaseId },
          },
          revalidate: ["sales", "purchases", "inventory", "cash"],
        };
      }

      const saleRes = await processSale(
        {
          items: saleItems,
          totalAmount: r.totalAmountCOP,
          userId: ctx.actor!.userId,
          customerId,
          payments: salePayments,
        },
        ctx,
      );

      const receipt = [
        `Venta registrada`,
        `Cliente: ${customerName}`,
        `Total: ${fmtCOP(r.totalAmountCOP)}`,
        `Pagos: ${r.payments.map((p) => `${p.accountName} ${fmtCOP(p.amountCOP)}`).join(" + ")}`,
        `Fecha: ${formatBogotaHumanDate(r.occurredAtBogota)} (${r.occurredAtBogota})`,
      ].join("\n");

      return {
        entityType: "sale",
        entityId: saleRes.saleId,
        receipt,
        auditAction: "mcp.sale.create",
        auditChanges: {
          totalAmountCOP: { old: null, new: r.totalAmountCOP },
          customer: { old: null, new: customerName },
        },
        revalidate: ["sales", "inventory", "cash"],
      };
    },
  });

  // 2. Layaway / Credit executor
  registerDraftCommitExecutor("layaway", {
    verifyBeforeCommit: async (tx, draft) => {
      const r = draft.resolvedPayload as { items: ResolvedSaleLine[] };
      for (const line of r.items) {
        if (line.isSerialized && line.productItemId) {
          const [unit] = await tx
            .select({ status: productItems.status, serial: productItems.serialNumber })
            .from(productItems)
            .where(eq(productItems.id, line.productItemId))
            .limit(1);
          if (!unit || unit.status !== "available") {
            return {
              ok: false,
              stale: true,
              reason: `La unidad ${unit?.serial ?? line.productItemId} ya no está disponible.`,
            };
          }
        }
      }
      return { ok: true };
    },
    execute: async (tx, draft, ctx): Promise<DraftCommitResult> => {
      const r = draft.resolvedPayload as {
        type: "credito" | "sin_interes";
        items: ResolvedSaleLine[];
        totalAmountCOP: number;
        initialDepositCOP: number;
        customer: {
          id: string | null;
          name: string;
          documentId: string | null;
          phone: string | null;
        };
        monthlyRate: number | null;
        termMonths: number | null;
        installmentCOP: number | null;
        accountId: string | null;
        accountName: string | null;
        paymentMethod: PaymentMethod;
        referenceCode: string | null;
        occurredAtBogota: string;
        expiresAtIso: string;
      };

      let customerId = r.customer.id;
      if (!customerId) {
        const docId =
          r.customer.documentId || (await getNextFictitiousCustomerDoc(tx));
        const created = await createCustomer(
          {
            documentId: docId,
            name: r.customer.name,
            phone: r.customer.phone ?? docId,
            email: "",
          },
          ctx,
        );
        customerId = created.id;
      }

      const layaway = await createLayaway(
        {
          customerId,
          type: r.type,
          items: r.items.map((l) => ({
            productId: l.productId,
            productItemId: l.productItemId,
            price: l.unitPriceCOP,
            quantity: l.quantity,
            isSerialized: l.isSerialized,
            unitCost: l.unitCostCOP,
          })),
          totalAmount: r.totalAmountCOP,
          initialDeposit: r.initialDepositCOP,
          termMonths: r.termMonths ?? undefined,
          interestRate: r.monthlyRate ?? undefined,
          expiresAt: new Date(r.expiresAtIso),
          paymentMethod: r.paymentMethod,
          accountId: r.accountId ?? undefined,
          referenceCode: r.referenceCode ?? undefined,
        },
        ctx,
      );

      const receipt = [
        r.type === "credito" ? "Crédito creado" : "Apartado sin interés creado",
        `Cliente: ${r.customer.name}`,
        `Total: ${fmtCOP(r.totalAmountCOP)}`,
        `Cuota inicial: ${fmtCOP(r.initialDepositCOP)}${r.accountName ? ` en ${r.accountName}` : ""}`,
        r.type === "credito" && r.termMonths && r.installmentCOP
          ? `Plan: ${r.termMonths} cuotas de ${fmtCOP(r.installmentCOP)} al ${((r.monthlyRate ?? 0.05) * 100).toFixed(0)}% mensual`
          : null,
        `Fecha: ${formatBogotaHumanDate(r.occurredAtBogota)} (${r.occurredAtBogota})`,
      ]
        .filter(Boolean)
        .join("\n");

      return {
        entityType: r.type,
        entityId: layaway.id,
        receipt,
        auditAction: `mcp.${r.type}.create`,
        auditChanges: {
          totalAmountCOP: { old: null, new: r.totalAmountCOP },
          initialDepositCOP: { old: null, new: r.initialDepositCOP },
          customer: { old: null, new: r.customer.name },
        },
        revalidate: ["layaways", "inventory", "cash"],
      };
    },
  });
}
