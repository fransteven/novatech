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
import {
  CREDIT_RATE_ERROR,
  isDraftRateCurrent,
  isValidMonthlyRate,
  resolveCreditRate,
  type CreditRateSource,
} from "@/lib/credit/rate";
import { principalForInstallment, simulateCredit } from "@/lib/credit/simulator";
import { getNextFictitiousCustomerDoc, isFictitiousCustomerDoc } from "@/lib/fictitious-documents";
import {
  checkCustomerDocument,
  checkIncomingSerial,
  checkPersonName,
  checkPhone,
} from "@/lib/agent-placeholders";
import { bogotaDateKey } from "@/lib/credit/daily-board";
import { formatBogotaHumanDate, parseBogotaIsoDate } from "@/mcp/sanitize";
import type { PaymentMethod } from "@/constants/payment-methods";
import type { McpActor } from "@/mcp/actor";
import type { DbExecutor, DbTx, ServiceContext } from "./service-context";

function fmtCOP(amount: number): string {
  return `$${Math.round(amount).toLocaleString("es-CO")} COP`;
}

/** Tasa mensual como porcentaje legible sin redondear a entero (0.035 → "3,5%"). */
export function fmtRate(rate: number): string {
  return `${(rate * 100).toLocaleString("es-CO", { maximumFractionDigits: 2 })}%`;
}

/** Checks de R-CRE-02 y motivo de confirmación si la tasa pactada difiere de la política. */
export function describeCreditRate(
  rate: ReturnType<typeof resolveCreditRate>,
  policyMonthlyRate: number,
): { check: RuleCheckItem; confirmationReason: string | null } {
  if (!rate.valid) {
    return {
      check: {
        rule: "R-CRE-02",
        result: "fail",
        detail: `${CREDIT_RATE_ERROR}; recibida: ${fmtRate(rate.monthlyRate)}, como fracción (0.06 = 6%).${rate.source === "policy" ? " Corrige `credit.monthlyRate` en /settings/agentes o indica la tasa pactada." : ""}`,
      },
      confirmationReason: null,
    };
  }
  const differs = Math.abs(rate.monthlyRate - policyMonthlyRate) > 1e-9;
  return {
    check: {
      rule: "R-CRE-02",
      result: "pass",
      detail:
        rate.source === "agreed"
          ? `Tasa mensual pactada: ${fmtRate(rate.monthlyRate)} (sugerida por política: ${fmtRate(policyMonthlyRate)}).`
          : `Tasa mensual sugerida por política aplicada: ${fmtRate(rate.monthlyRate)}.`,
    },
    confirmationReason: differs
      ? `Tasa pactada ${fmtRate(rate.monthlyRate)} mensual distinta a la sugerida (${fmtRate(policyMonthlyRate)}).`
      : null,
  };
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

export interface ResolvedCustomer {
  id: string | null;
  name: string;
  documentId: string | null;
  phone: string | null;
  isNew: boolean;
  useFictitiousDoc: boolean;
}

const COUNTER_CUSTOMER_NAME = "Cliente mostrador (FIC)";

/**
 * Devuelve el id del cliente resuelto en el borrador, creándolo dentro de `tx`
 * si es nuevo (documento FIC-XXXXXX si no entregó cédula, R-VEN-04).
 */
export async function ensureAgentCustomer(
  tx: DbTx,
  customer: Pick<ResolvedCustomer, "id" | "name" | "documentId" | "phone">,
  ctx: ServiceContext,
): Promise<{ id: string; name: string }> {
  if (customer.id) return { id: customer.id, name: customer.name };
  const docId = customer.documentId || (await getNextFictitiousCustomerDoc(tx));
  const name = customer.name === COUNTER_CUSTOMER_NAME ? `Cliente ${docId}` : customer.name;
  const created = await createCustomer(
    {
      documentId: docId,
      name,
      phone: customer.phone ?? docId,
      email: "",
    },
    ctx,
  );
  return { id: created.id, name };
}

export async function resolveCustomerSpec(input: {
  customerId?: string;
  customerName?: string;
  customerDocument?: string;
  customerPhone?: string;
  required: boolean;
}): Promise<{
  customer: ResolvedCustomer | null;
  checks: RuleCheckItem[];
  missing: DraftMissingItem[];
  blocked: boolean;
}> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];
  let blocked = false;

  // R-GEN-03: datos desconocidos se omiten; nunca placeholders del modelo.
  const placeholderFailures = [
    input.customerDocument?.trim() ? checkCustomerDocument(input.customerDocument) : null,
    input.customerPhone?.trim() ? checkPhone(input.customerPhone, "customerPhone") : null,
    input.customerName?.trim() ? checkPersonName(input.customerName, "customerName") : null,
  ].filter((c): c is { ok: false; reason: string } => c !== null && !c.ok);
  if (placeholderFailures.length > 0) {
    for (const failure of placeholderFailures) {
      checks.push({ rule: "R-GEN-03", result: "fail", detail: failure.reason });
    }
    return { customer: null, checks, missing, blocked: true };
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

    if (input.customerDocument?.trim() && isFictitiousCustomerDoc(input.customerDocument)) {
      checks.push({
        rule: "R-GEN-03",
        result: "fail",
        detail: `No existe un cliente con documento ${input.customerDocument.trim().toUpperCase()}. Los FIC-XXXXXX solo sirven para buscar clientes existentes: para un cliente nuevo sin cédula omite \`customerDocument\` y el servidor asigna el siguiente consecutivo.`,
      });
      return { customer: null, checks, missing, blocked: true };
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
      name: COUNTER_CUSTOMER_NAME,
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

  // 3. Parte de pago (R-VEN-06): sin peritaje ni checklist
  if (input.tradeIn) {
    if (input.tradeIn.newProduct) {
      createsNewEntity.push(`producto "${input.tradeIn.newProduct.name}"`);
    }
    if (!input.tradeIn.productId && !input.tradeIn.newProduct) {
      missing.push({
        field: "tradeIn.productId",
        question: "Indica el `productId` o `newProduct` del equipo recibido como parte de pago.",
      });
    }
    const tradeSerial = input.tradeIn.serialNumber?.trim();
    if (tradeSerial) {
      const serialCheck = checkIncomingSerial(tradeSerial, "tradeIn.useProvisionalSerial: true");
      if (!serialCheck.ok) {
        blocked = true;
        checks.push({ rule: "R-GEN-03", result: "fail", detail: serialCheck.reason });
      }
    } else if (!input.tradeIn.useProvisionalSerial) {
      missing.push({
        field: "tradeIn.serialNumber",
        question:
          "Indica el IMEI/serial del equipo recibido o `tradeIn.useProvisionalSerial: true` si no se tiene (el servidor asigna SN-FIC-XXXXXX).",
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

/**
 * Precio de venta a partir de una cuota pactada ("6 cuotas de $530.000"):
 * precio = cuota inicial + valor presente de las cuotas a la tasa del crédito.
 */
export function priceFromAgreedInstallment(params: {
  agreedInstallmentCOP: number;
  termMonths: number;
  initialDepositCOP: number;
  monthlyRate: number;
}): { ok: true; priceCOP: number; check: RuleCheckItem } | { ok: false; check: RuleCheckItem } {
  if (!isValidMonthlyRate(params.monthlyRate)) {
    return {
      ok: false,
      check: {
        rule: "R-CRE-02",
        result: "fail",
        detail: `No se puede derivar el precio de la cuota pactada. ${CREDIT_RATE_ERROR}; recibida: ${fmtRate(params.monthlyRate)}.`,
      },
    };
  }
  try {
    const principalCOP = principalForInstallment({
      installmentCOP: params.agreedInstallmentCOP,
      monthlyRate: params.monthlyRate,
      termMonths: params.termMonths,
    });
    const priceCOP = Math.round(params.initialDepositCOP) + principalCOP;
    return {
      ok: true,
      priceCOP,
      check: {
        rule: "R-CRE-01",
        result: "info",
        detail: `Cuota pactada ${params.termMonths} × ${fmtCOP(params.agreedInstallmentCOP)} al ${fmtRate(params.monthlyRate)}: capital ${fmtCOP(principalCOP)} + inicial ${fmtCOP(params.initialDepositCOP)} → precio de venta ${fmtCOP(priceCOP)}.`,
      },
    };
  } catch (err) {
    return {
      ok: false,
      check: {
        rule: "R-CRE-04",
        result: "fail",
        detail: err instanceof Error ? err.message : "Cuota pactada inválida.",
      },
    };
  }
}

export interface PrepareLayawayInput {
  draftId?: string;
  type: "credito" | "sin_interes";
  /** `unitPriceCOP` puede omitirse si se envía `agreedInstallmentCOP` (una sola unidad). */
  items: Array<Omit<SaleItemInput, "unitPriceCOP"> & { unitPriceCOP?: number }>;
  customerId?: string;
  customerName?: string;
  customerDocument?: string;
  customerPhone?: string;
  initialDepositCOP: number;
  termMonths?: number;
  targetInstallmentCOP?: number;
  /** Cuota fija pactada con el cliente: el precio sale del valor presente (requiere termMonths). */
  agreedInstallmentCOP?: number;
  /** Tasa pactada por el socio (fracción, > 0.03). Omitida = sugerida por política (R-CRE-02). */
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
  const rate = resolveCreditRate(input.requestedMonthlyRate, policy.monthlyRate);
  const rateInfo = describeCreditRate(rate, policy.monthlyRate);
  const occurredAtDate = input.occurredAt
    ? parseBogotaIsoDate(input.occurredAt)
    : new Date();
  if (!occurredAtDate) {
    missing.push({
      field: "occurredAt",
      question: "Indica una fecha de inicio válida (YYYY-MM-DD).",
    });
  }

  // 0. Cuota pactada → precio de venta (solo crédito, una unidad)
  let rawItems = input.items ?? [];
  if (input.agreedInstallmentCOP !== undefined) {
    if (input.type !== "credito") {
      blocked = true;
      checks.push({
        rule: "R-CRE-01",
        result: "fail",
        detail: "`agreedInstallmentCOP` solo aplica a créditos (type 'credito').",
      });
    } else if (rawItems.length !== 1 || rawItems[0].quantity !== 1) {
      blocked = true;
      checks.push({
        rule: "R-CRE-01",
        result: "fail",
        detail: "La cuota pactada solo se puede usar con una sola unidad; para varias líneas envía el precio de contado de cada una.",
      });
    } else if (rawItems[0].unitPriceCOP !== undefined || input.targetInstallmentCOP !== undefined) {
      blocked = true;
      checks.push({
        rule: "R-CRE-01",
        result: "fail",
        detail: "Envía el precio de contado (`unitPriceCOP`) o la cuota pactada (`agreedInstallmentCOP` + `termMonths`), no ambos.",
      });
    } else if (input.termMonths === undefined) {
      missing.push({
        field: "termMonths",
        question: "¿A cuántas cuotas se pactó el crédito? (requerido con `agreedInstallmentCOP`).",
      });
    } else {
      const pricing = priceFromAgreedInstallment({
        agreedInstallmentCOP: input.agreedInstallmentCOP,
        termMonths: input.termMonths,
        initialDepositCOP: input.initialDepositCOP ?? 0,
        monthlyRate: rate.monthlyRate,
      });
      checks.push(pricing.check);
      if (pricing.ok) {
        rawItems = [{ ...rawItems[0], unitPriceCOP: pricing.priceCOP }];
      } else {
        blocked = true;
      }
    }
  }

  const pricedItems: SaleItemInput[] = [];
  for (const [idx, item] of rawItems.entries()) {
    if (item.unitPriceCOP === undefined) {
      if (input.agreedInstallmentCOP === undefined) {
        missing.push({
          field: `items[${idx}].unitPriceCOP`,
          question: `Ítem #${idx + 1}: indica el precio de contado o, en crédito de una unidad, la cuota pactada (\`agreedInstallmentCOP\` + \`termMonths\`).`,
        });
      }
      continue;
    }
    pricedItems.push({ ...item, unitPriceCOP: item.unitPriceCOP });
  }

  // 1. Validar líneas (R-VEN-01, R-VEN-02)
  const linesRes = await resolveAndValidateSaleLines(db, pricedItems);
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
    checks.push(rateInfo.check);
    if (!rate.valid) blocked = true;

    if (input.termMonths === undefined && input.targetInstallmentCOP === undefined) {
      missing.push({
        field: "termMonths",
        question: `¿A cuántos meses es el crédito? (R-CRE-04: entre 1 y ${policy.maxTermMonths} meses; sugerido ${policy.defaultTermMonths}).`,
      });
    } else if (rate.valid && totalAmountCOP > 0 && initialDepositCOP < totalAmountCOP) {
      try {
        simulation = simulateCredit({
          priceCOP: totalAmountCOP,
          downPaymentCOP: initialDepositCOP,
          termMonths: input.termMonths,
          targetInstallmentCOP: input.targetInstallmentCOP,
          monthlyRate: rate.monthlyRate,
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
        if (
          input.agreedInstallmentCOP !== undefined &&
          Math.abs(simulation.installmentCOP - input.agreedInstallmentCOP) > 1
        ) {
          checks.push({
            rule: "R-CRE-03",
            result: "warn",
            detail: `La cuota calculada (${fmtCOP(simulation.installmentCOP)}) difiere de la pactada (${fmtCOP(input.agreedInstallmentCOP)}).`,
          });
        }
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
    extraReasons:
      input.type === "credito" && rateInfo.confirmationReason
        ? [rateInfo.confirmationReason]
        : [],
  });

  const paymentMethod: PaymentMethod =
    input.paymentMethod ??
    (resolvedAccount ? defaultMethodForAccountType(resolvedAccount.type) : "cash");

  const grossMarginCOP = linesRes.resolved.reduce(
    (sum, l) => sum + (l.unitPriceCOP - l.unitCostCOP) * l.quantity,
    0,
  );

  const resolvedPayload: Record<string, unknown> = {
    type: input.type,
    items: linesRes.resolved,
    totalAmountCOP,
    initialDepositCOP,
    customer: custRes.customer,
    monthlyRate: input.type === "credito" ? rate.monthlyRate : null,
    rateSource: input.type === "credito" ? rate.source : null,
    termMonths: resolvedTermMonths,
    installmentCOP: simulation?.installmentCOP ?? null,
    lastInstallmentCOP: simulation?.lastInstallmentCOP ?? null,
    totalInterestCOP: simulation?.totalInterestCOP ?? null,
    totalPayableCOP: simulation?.totalPayableCOP ?? null,
    grossMarginCOP,
    deliveredOnCreate: input.type === "credito",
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
              ? `Crear crédito para ${custRes.customer.name} por ${fmtCOP(totalAmountCOP)} de contado (inicial ${fmtCOP(initialDepositCOP)}, capital ${fmtCOP(simulation.principalCOP)}, ${simulation.termMonths} cuotas de ${fmtCOP(simulation.installmentCOP)} al ${fmtRate(rate.monthlyRate)} mensual; total a pagar ${fmtCOP(simulation.totalPayableCOP)}) el ${occurredAtHuman}.`
              : `Crear apartado sin interés para ${custRes.customer.name} por ${fmtCOP(totalAmountCOP)} (abono inicial ${fmtCOP(initialDepositCOP)}) el ${occurredAtHuman}.`,
          effects: [
            ...linesRes.resolved.map((l) =>
              input.type === "credito"
                ? `Entrega al cliente: ${l.quantity}× ${l.productName}${l.serialNumber ? ` (${l.serialNumber})` : ""} — sale del stock disponible vinculada al crédito (no queda pendiente de recoger)`
                : `Reservar inventario: ${l.quantity}× ${l.productName}${l.serialNumber ? ` (${l.serialNumber})` : ""} (se entrega al liquidar)`,
            ),
            ...(initialDepositCOP > 0 && resolvedAccount
              ? [`Ingreso cuota inicial: +${fmtCOP(initialDepositCOP)} en ${resolvedAccount.name}`]
              : ["Sin abono inicial (sin movimiento de caja)"]),
            ...(simulation
              ? [
                  `Tasa mensual ${rate.source === "agreed" ? "pactada" : "sugerida por política"}: ${fmtRate(rate.monthlyRate)} (sistema francés)`,
                  `Cronograma: ${simulation.termMonths} cuotas de ${fmtCOP(simulation.installmentCOP)}${simulation.lastInstallmentCOP !== simulation.installmentCOP ? ` (última ${fmtCOP(simulation.lastInstallmentCOP)})` : ""}`,
                  `Intereses totales: ${fmtCOP(simulation.totalInterestCOP)}`,
                  `Total a pagar (inicial + cuotas): ${fmtCOP(simulation.totalPayableCOP)}`,
                  `Margen bruto del equipo (contado − costo): ${fmtCOP(grossMarginCOP)}; los intereses se reconocen aparte, cuota a cuota`,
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
      const { id: customerId, name: customerName } = await ensureAgentCustomer(
        tx,
        r.customer,
        ctx,
      );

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
      const r = draft.resolvedPayload as {
        type: "credito" | "sin_interes";
        items: ResolvedSaleLine[];
        monthlyRate: number | null;
        rateSource?: CreditRateSource | null;
      };

      // R-CRE-02: tasa sobre el piso y, si salió de la política, aún vigente.
      if (r.type === "credito") {
        const policy = await getCreditPolicies();
        if (!isDraftRateCurrent(r, policy.monthlyRate)) {
          return {
            ok: false,
            stale: true,
            reason: `La tasa de política cambió o la del borrador ya no es válida (borrador ${r.monthlyRate === null ? "sin tasa" : fmtRate(r.monthlyRate)}, política ${fmtRate(policy.monthlyRate)}).`,
          };
        }
      }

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
        totalPayableCOP?: number | null;
        accountId: string | null;
        accountName: string | null;
        paymentMethod: PaymentMethod;
        referenceCode: string | null;
        occurredAtBogota: string;
        expiresAtIso: string;
      };

      const { id: customerId } = await ensureAgentCustomer(tx, r.customer, ctx);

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
        r.type === "credito" && r.termMonths && r.installmentCOP && r.monthlyRate !== null
          ? `Plan: ${r.termMonths} cuotas de ${fmtCOP(r.installmentCOP)} al ${fmtRate(r.monthlyRate)} mensual${r.totalPayableCOP ? ` (total a pagar ${fmtCOP(r.totalPayableCOP)})` : ""}`
          : null,
        ...r.items.map(
          (l) =>
            `${r.type === "credito" ? "Entregado" : "Reservado"}: ${l.quantity}× ${l.productName}${l.serialNumber ? ` · serial ${l.serialNumber}` : ""}${l.productItemId ? ` · productItemId ${l.productItemId}` : ""}`,
        ),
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
