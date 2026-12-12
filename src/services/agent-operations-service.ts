import { db } from "@/db";
import {
  categories,
  expenseCategories,
  productItems,
  products,
  providers,
  purchaseDetails,
} from "@/db/schema";
import { and, asc, eq, ilike, inArray, isNotNull } from "drizzle-orm";
import {
  computeTargetFingerprint,
  evaluateConfirmationWithPolicy,
  registerDraftCommitExecutor,
  upsertAgentDraft,
  type DraftMissingItem,
  type PrepareDraftResponse,
  type RuleCheckItem,
} from "./agent-draft-service";
import {
  createCashTransfer,
  getCashAccountBalance,
  getCashAccountsWithBalance,
} from "./cash-service";
import { matchCashAccountFromList } from "./agent-query-service";
import { createExpense, createExpenseCategory } from "./expense-service";
import { PurchaseService } from "./purchase-service";
import { createProduct, generateProductSku } from "./product-service";
import { allocateExtraCosts } from "@/lib/purchase-costs";
import {
  getNextFictitiousInvoiceNumber,
  getNextFictitiousSerials,
} from "@/lib/fictitious-documents";
import {
  checkIncomingSerial,
  checkInvoiceNumber,
  checkPersonName,
  checkPhone,
} from "@/lib/agent-placeholders";
import { bogotaDateKey, bogotaDayDiff } from "@/lib/credit/daily-board";
import { formatBogotaHumanDate, parseBogotaIsoDate } from "@/mcp/sanitize";
import type { PaymentMethod } from "@/constants/payment-methods";
import type { ItemCondition } from "@/lib/validators/inventory-validator";
import type { McpActor } from "@/mcp/actor";
import type { DbTx, ServiceContext } from "./service-context";

function fmtCOP(amount: number): string {
  return `$${Math.round(amount).toLocaleString("es-CO")} COP`;
}

function defaultMethodForAccountType(type: string): PaymentMethod {
  if (type === "cash") return "cash";
  if (type === "wallet") return "wallet";
  if (type === "card_processor") return "card";
  return "transfer";
}

// ── 1. PREPARE PURCHASE ─────────────────────────────────────────────

export interface PreparePurchaseLineInput {
  productId?: string;
  /** Si el producto no existe en catálogo (R-INV-05), se crea dentro del commit. */
  newProduct?: {
    name: string;
    categoryName: string;
    isSerialized: boolean;
    suggestedPriceCOP: number;
    warrantyMonths?: number;
  };
  quantity: number;
  unitCostCOP: number;
  condition?: ItemCondition;
  warrantyMonths?: number;
  serialNumbers?: string[];
  /** Para equipos serializados en tránsito cuyo IMEI aún no llega (asigna SN-FIC-XXXXXX). */
  useProvisionalSerials?: boolean;
  barcodes?: string[];
  /** Opcional (celulares/relojes): % de salud de batería, se guarda en conditionDetails. */
  batteryHealth?: number;
  notes?: string;
}

export interface PreparePurchasePaymentSplit {
  accountId?: string;
  accountHint?: string;
  amountCOP: number;
  paymentMethod?: PaymentMethod;
  referenceCode?: string;
}

export interface PreparePurchaseInput {
  draftId?: string;
  providerId?: string;
  providerName?: string;
  providerPhone?: string;
  purchaseDate?: string;
  invoiceNumber?: string;
  notes?: string;
  lines: PreparePurchaseLineInput[];
  extraCosts?: Array<{ concept: string; amountCOP: number; notes?: string }>;
  /** Lista de pagos (0 = a crédito; 1+ = pago total, parcial o desde varias cuentas). */
  payments?: PreparePurchasePaymentSplit[];
  /** Confirmación explícita sobre GMF 4x1000 cuando se paga desde banco (R-COM-04). */
  gmfConfirmed?: boolean;
}

export interface ResolvedPurchaseProvider {
  id: string | null;
  name: string;
  phone: string | null;
  isNew: boolean;
}

export interface ResolvedPurchaseLine {
  productId: string | null;
  productName: string;
  isSerialized: boolean;
  newProduct?: PreparePurchaseLineInput["newProduct"];
  quantity: number;
  unitCostCOP: number;
  /** Costo aterrizado por unidad (base + prorrateo de costos extra). */
  landedUnitCostCOP: number;
  condition: ItemCondition;
  warrantyMonths: number | null;
  serialNumbers: string[];
  useProvisionalSerials: boolean;
  barcodes: string[];
  conditionDetails: { batteryHealth?: number } | null;
  notes?: string;
}

export interface ResolvedPurchasePayment {
  accountId: string;
  accountName: string;
  accountType: string;
  amountCOP: number;
  paymentMethod: PaymentMethod;
  referenceCode?: string;
}

/** Payload resuelto de una compra: lo que el ejecutor necesita para registrarla. */
export interface ResolvedPurchasePayload {
  provider: ResolvedPurchaseProvider;
  purchaseDateBogota: string;
  occurredAtIso: string;
  invoiceNumber: string | null;
  notes: string | null;
  lines: ResolvedPurchaseLine[];
  extraCosts: Array<{ concept: string; amount: number; notes?: string }>;
  payments: ResolvedPurchasePayment[];
  subtotalCOP: number;
  extraCostsCOP: number;
  totalCOP: number;
  totalPaidCOP: number;
}

export interface PurchaseAnalysis {
  checks: RuleCheckItem[];
  missing: DraftMissingItem[];
  createsNewEntity: string[];
  blocked: boolean;
  resolvedProvider: ResolvedPurchaseProvider | null;
  purchaseDateObj: Date | null;
  rawInvoice: string | null;
  resolvedLines: ResolvedPurchaseLine[];
  allExplicitSerials: string[];
  extraCosts: ResolvedPurchasePayload["extraCosts"];
  extraCostsTotal: number;
  subtotalCOP: number;
  totalCOP: number;
  resolvedPayments: ResolvedPurchasePayment[];
  totalPaidCOP: number;
}

/**
 * Valida una compra (reglas R-INV-*, R-COM-*, R-CAJ-*) sin persistir nada.
 * `incomingByAccount` suma al saldo de cada cuenta el dinero que entra en la
 * misma operación (ej. el abono del cliente con el que se paga al proveedor).
 */
export async function analyzePurchase(
  input: PreparePurchaseInput,
  options: { incomingByAccount?: Map<string, number> } = {},
): Promise<PurchaseAnalysis> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];
  const createsNewEntity: string[] = [];
  let blocked = false;

  checks.push({
    rule: "R-INV-01",
    result: "pass",
    detail: "Ingreso de inventario canalizado vía compra (PurchaseService.createPurchase).",
  });

  if (!input.lines || input.lines.length === 0) {
    missing.push({
      field: "lines",
      question: "La compra necesita al menos una línea de producto con cantidad y costo unitario.",
    });
  }

  // Fecha de compra (R-COM-03: no puede ser futura)
  const purchaseDateObj = input.purchaseDate
    ? parseBogotaIsoDate(input.purchaseDate)
    : new Date();
  if (!purchaseDateObj) {
    missing.push({
      field: "purchaseDate",
      question: "Indica una fecha de compra válida en formato YYYY-MM-DD.",
    });
  } else {
    const daysAhead = bogotaDayDiff(new Date(), purchaseDateObj);
    if (daysAhead > 0) {
      blocked = true;
      checks.push({
        rule: "R-COM-03",
        result: "fail",
        detail: `La fecha de compra (${bogotaDateKey(purchaseDateObj)}) es futura. No se permiten fechas futuras.`,
      });
    } else {
      checks.push({
        rule: "R-COM-03",
        result: "pass",
        detail: `Fecha de compra válida: ${bogotaDateKey(purchaseDateObj)} (${formatBogotaHumanDate(purchaseDateObj)}).`,
      });
    }
  }

  // Factura (R-COM-02)
  const rawInvoice = input.invoiceNumber?.trim() || null;
  const invoiceCheck = rawInvoice ? checkInvoiceNumber(rawInvoice) : null;
  if (invoiceCheck && !invoiceCheck.ok) {
    blocked = true;
    checks.push({ rule: "R-COM-02", result: "fail", detail: invoiceCheck.reason });
  } else {
    checks.push({
      rule: "R-COM-02",
      result: "pass",
      detail: rawInvoice
        ? `Factura legal registrada: ${rawInvoice}.`
        : "Sin factura legal: el servidor asignará el siguiente consecutivo FIC-XXXXXXX al confirmar.",
    });
  }

  // Proveedor (R-COM-01) — R-GEN-03: sin nombres ni teléfonos de relleno
  for (const failure of [
    input.providerName?.trim() ? checkPersonName(input.providerName, "providerName") : null,
    input.providerPhone?.trim() ? checkPhone(input.providerPhone, "providerPhone") : null,
  ]) {
    if (failure && !failure.ok) {
      blocked = true;
      checks.push({ rule: "R-GEN-03", result: "fail", detail: failure.reason });
    }
  }
  let resolvedProvider: ResolvedPurchaseProvider | null = null;
  if (input.providerId) {
    const [prov] = await db
      .select()
      .from(providers)
      .where(eq(providers.id, input.providerId))
      .limit(1);
    if (!prov) {
      blocked = true;
      checks.push({
        rule: "R-COM-01",
        result: "fail",
        detail: `Proveedor con ID ${input.providerId} no existe.`,
      });
    } else {
      resolvedProvider = { id: prov.id, name: prov.name, phone: prov.phone, isNew: false };
      checks.push({ rule: "R-COM-01", result: "pass", detail: `Proveedor: ${prov.name}.` });
    }
  } else if (input.providerName?.trim()) {
    const matched = await db
      .select()
      .from(providers)
      .where(ilike(providers.name, input.providerName.trim()))
      .limit(1);
    if (matched[0]) {
      resolvedProvider = {
        id: matched[0].id,
        name: matched[0].name,
        phone: matched[0].phone,
        isNew: false,
      };
      checks.push({ rule: "R-COM-01", result: "pass", detail: `Proveedor encontrado: ${matched[0].name}.` });
    } else {
      resolvedProvider = {
        id: null,
        name: input.providerName.trim(),
        phone: input.providerPhone?.trim() || null,
        isNew: true,
      };
      createsNewEntity.push(`proveedor "${resolvedProvider.name}"`);
      checks.push({
        rule: "R-COM-01",
        result: "info",
        detail: `Se creará proveedor nuevo "${resolvedProvider.name}" al confirmar.`,
      });
    }
  } else {
    missing.push({
      field: "providerName",
      question: "¿Cuál es el proveedor de esta compra? (Si es una persona que vende un usado, su nombre y teléfono).",
    });
  }

  // Validar líneas de productos y seriales
  const resolvedLines: ResolvedPurchaseLine[] = [];

  const allExplicitSerials: string[] = [];

  for (const [idx, line] of (input.lines ?? []).entries()) {
    let productRow: typeof products.$inferSelect | null = null;
    if (line.productId) {
      const [found] = await db
        .select()
        .from(products)
        .where(eq(products.id, line.productId))
        .limit(1);
      if (!found) {
        blocked = true;
        checks.push({
          rule: "R-INV-05",
          result: "fail",
          detail: `Línea #${idx + 1}: producto ${line.productId} no existe en catálogo.`,
        });
        continue;
      }
      productRow = found;
    } else if (!line.newProduct) {
      missing.push({
        field: `lines[${idx}].productId`,
        question: `Línea #${idx + 1}: especifica \`productId\` existente o \`newProduct\` para crearlo (R-INV-05).`,
      });
      continue;
    } else {
      createsNewEntity.push(`producto "${line.newProduct.name}"`);
    }

    const isSerialized = productRow
      ? productRow.isSerialized
      : Boolean(line.newProduct!.isSerialized);
    const productName = productRow ? productRow.name : line.newProduct!.name;
    const condition: ItemCondition = isSerialized ? (line.condition ?? "new") : "new";

    // R-INV-02 / R-INV-03
    const cleanedSerials = (line.serialNumbers ?? []).map((s) => s.trim()).filter(Boolean);
    if (!isSerialized) {
      if (cleanedSerials.length > 0) {
        blocked = true;
        checks.push({
          rule: "R-INV-03",
          result: "fail",
          detail: `Línea #${idx + 1} ("${productName}") es no serializada: serial_number debe ser NULL (no envíes serialNumbers).`,
        });
      } else {
        checks.push({
          rule: "R-INV-03",
          result: "pass",
          detail: `Línea #${idx + 1} ("${productName}") no serializada con serial NULL.`,
        });
      }
    } else {
      const bogus = cleanedSerials
        .map((serial) => checkIncomingSerial(serial))
        .find((c): c is { ok: false; reason: string } => !c.ok);
      if (bogus) {
        blocked = true;
        checks.push({
          rule: "R-INV-02",
          result: "fail",
          detail: `"${productName}": ${bogus.reason}`,
        });
      } else if (cleanedSerials.length === 0 && !line.useProvisionalSerials) {
        missing.push({
          field: `lines[${idx}].serialNumbers`,
          question: `"${productName}" es serializado (${line.quantity} unidad/es). Proporciona los ${line.quantity} serial(es)/IMEI o indica \`useProvisionalSerials: true\` si viene en tránsito.`,
        });
      } else if (
        !line.useProvisionalSerials &&
        cleanedSerials.length !== line.quantity
      ) {
        blocked = true;
        checks.push({
          rule: "R-INV-02",
          result: "fail",
          detail: `"${productName}": se requieren ${line.quantity} serial(es)/IMEI y se recibieron ${cleanedSerials.length}.`,
        });
      } else {
        allExplicitSerials.push(...cleanedSerials);
        checks.push({
          rule: "R-INV-02",
          result: "pass",
          detail: line.useProvisionalSerials
            ? `"${productName}": se asignarán ${line.quantity} serial(es) provisionales SN-FIC-XXXXXX.`
            : `"${productName}": ${cleanedSerials.length} serial(es) validados.`,
        });
      }
    }

    // R-INV-04: la condición y la garantía son de la unidad física. Un usado
    // (consola, celular, reloj...) no exige peritaje ni checklist.
    const conditionDetails =
      isSerialized && line.batteryHealth !== undefined
        ? { batteryHealth: line.batteryHealth }
        : null;
    if (isSerialized && condition !== "new") {
      checks.push({
        rule: "R-INV-04",
        result: "info",
        detail: `"${productName}": unidad ${condition === "used" ? "usada" : "reacondicionada"}${line.warrantyMonths !== undefined ? ` con garantía de ${line.warrantyMonths} mes(es)` : " (garantía del modelo/política)"}.`,
      });
    }

    resolvedLines.push({
      productId: productRow?.id ?? null,
      productName,
      isSerialized,
      newProduct: line.newProduct,
      quantity: line.quantity,
      unitCostCOP: Math.round(line.unitCostCOP),
      landedUnitCostCOP: Math.round(line.unitCostCOP),
      condition,
      warrantyMonths: line.warrantyMonths ?? null,
      serialNumbers: cleanedSerials,
      useProvisionalSerials: Boolean(line.useProvisionalSerials),
      barcodes: (line.barcodes ?? []).map((b) => b.trim()).filter(Boolean),
      conditionDetails,
      notes: line.notes,
    });
  }

  // Verificar duplicados de seriales explícitos (en el lote o en DB)
  if (allExplicitSerials.length > 0) {
    const normalizedSet = new Set<string>();
    for (const s of allExplicitSerials) {
      const key = s.toUpperCase();
      if (normalizedSet.has(key)) {
        blocked = true;
        checks.push({
          rule: "R-INV-02",
          result: "fail",
          detail: `Serial duplicado en la misma compra: "${s}".`,
        });
      }
      normalizedSet.add(key);
    }

    const existingSerials = await db
      .select({ serialNumber: productItems.serialNumber })
      .from(productItems)
      .where(inArray(productItems.serialNumber, allExplicitSerials));
    if (existingSerials.length > 0) {
      blocked = true;
      checks.push({
        rule: "R-INV-02",
        result: "fail",
        detail: `Serial(es) ya registrados en inventario: ${existingSerials.map((e) => e.serialNumber).join(", ")}.`,
      });
    }
  }

  // Costos adicionales y totales
  const extraCosts = (input.extraCosts ?? [])
    .filter((c) => c.amountCOP > 0)
    .map((c) => ({
      concept: c.concept.trim(),
      amount: Math.round(c.amountCOP),
      notes: c.notes,
    }));
  const extraCostsTotal = extraCosts.reduce((s, c) => s + c.amount, 0);
  const allocation =
    resolvedLines.length > 0
      ? allocateExtraCosts(
          resolvedLines.map((l) => ({ quantity: l.quantity, unitCost: l.unitCostCOP })),
          extraCostsTotal,
        )
      : { subtotal: 0, extraCostsAmount: 0, total: 0, lines: [] };
  // El costo aterrizado (con prorrateo) es el que se usa al vender (R-VEN-01).
  for (const [idx, line] of resolvedLines.entries()) {
    const alloc = allocation.lines[idx];
    if (alloc) {
      line.landedUnitCostCOP = Math.round(
        Math.max(alloc.landedUnitCost, ...(alloc.landedUnitCosts ?? [])),
      );
    }
  }

  // Pagos (R-COM-05, R-COM-04 GMF, R-CAJ-01, R-CAJ-02)
  const { accounts } = await getCashAccountsWithBalance();
  const resolvedPayments: ResolvedPurchasePayment[] = [];

  const totalByAccount = new Map<string, { name: string; balance: number; needed: number }>();
  let paidFromBank = false;

  for (const [idx, pay] of (input.payments ?? []).entries()) {
    const match = matchCashAccountFromList(accounts, pay.accountId ?? pay.accountHint);
    if (match.status !== "matched" || !match.account) {
      missing.push({
        field: `payments[${idx}].accountId`,
        question:
          match.status === "ambiguous"
            ? `Pago #${idx + 1}: "${pay.accountHint}" es ambiguo (R-CAJ-01). Elige la cuenta con titular:`
            : `Pago #${idx + 1}: ¿de qué cuenta sale el pago de ${fmtCOP(pay.amountCOP)}?`,
        options: match.candidates.map((a) => a.name),
      });
      continue;
    }

    if (match.account.type === "bank") paidFromBank = true;
    const accAgg = totalByAccount.get(match.account.id) ?? {
      name: match.account.name,
      balance: match.account.balance,
      needed: 0,
    };
    accAgg.needed += Math.round(pay.amountCOP);
    totalByAccount.set(match.account.id, accAgg);

    resolvedPayments.push({
      accountId: match.account.id,
      accountName: match.account.name,
      accountType: match.account.type,
      amountCOP: Math.round(pay.amountCOP),
      paymentMethod: pay.paymentMethod ?? defaultMethodForAccountType(match.account.type),
      referenceCode: pay.referenceCode?.trim() || undefined,
    });
  }

  for (const [accountId, agg] of totalByAccount.entries()) {
    const incoming = options.incomingByAccount?.get(accountId) ?? 0;
    if (agg.needed > agg.balance + incoming) {
      blocked = true;
      checks.push({
        rule: "R-CAJ-02",
        result: "fail",
        detail: `Fondos insuficientes en "${agg.name}": saldo ${fmtCOP(agg.balance)}${incoming > 0 ? ` + ingreso del cliente ${fmtCOP(incoming)}` : ""}, egreso total ${fmtCOP(agg.needed)}.`,
      });
    }
  }

  const totalPaidCOP = resolvedPayments.reduce((s, p) => s + p.amountCOP, 0);
  if (allocation.total > 0 && totalPaidCOP > allocation.total + 1) {
    blocked = true;
    checks.push({
      rule: "R-COM-05",
      result: "fail",
      detail: `La suma de pagos (${fmtCOP(totalPaidCOP)}) supera el total de la compra (${fmtCOP(allocation.total)}).`,
    });
  }

  // R-COM-04: si se paga desde cuenta bancaria, preguntar si aplica GMF 4x1000
  const hasGmfCost = extraCosts.some((c) => /gmf|4x1000|4\s*x\s*1000/i.test(c.concept));
  if (paidFromBank && !hasGmfCost && input.gmfConfirmed !== true) {
    missing.push({
      field: "gmfConfirmed",
      question:
        "El pago sale de una cuenta bancaria (R-COM-04). ¿Aplica GMF (4x1000)? Si aplica, agrégalo en `extraCosts`; si está exenta, confirma con `gmfConfirmed: true`.",
    });
  }

  return {
    checks,
    missing,
    createsNewEntity,
    blocked,
    resolvedProvider,
    purchaseDateObj,
    rawInvoice,
    resolvedLines,
    allExplicitSerials,
    extraCosts,
    extraCostsTotal,
    subtotalCOP: Math.round(allocation.subtotal),
    totalCOP: Math.round(allocation.total),
    resolvedPayments,
    totalPaidCOP,
  };
}

/** Arma el payload que consume `executeResolvedPurchase` (requiere proveedor resuelto). */
export function buildResolvedPurchasePayload(
  analysis: PurchaseAnalysis,
  provider: ResolvedPurchaseProvider,
  occurredAt: Date,
  notes: string | undefined,
): ResolvedPurchasePayload {
  return {
    provider,
    purchaseDateBogota: bogotaDateKey(occurredAt),
    occurredAtIso: occurredAt.toISOString(),
    invoiceNumber: analysis.rawInvoice,
    notes: notes?.trim() || null,
    lines: analysis.resolvedLines,
    extraCosts: analysis.extraCosts,
    payments: analysis.resolvedPayments,
    subtotalCOP: analysis.subtotalCOP,
    extraCostsCOP: Math.round(analysis.extraCostsTotal),
    totalCOP: analysis.totalCOP,
    totalPaidCOP: analysis.totalPaidCOP,
  };
}

export async function preparePurchaseDraft(
  input: PreparePurchaseInput,
  actor: McpActor,
): Promise<PrepareDraftResponse> {
  const analysis = await analyzePurchase(input);
  const {
    checks,
    missing,
    createsNewEntity,
    blocked,
    resolvedProvider,
    purchaseDateObj,
    rawInvoice,
    resolvedLines,
    allExplicitSerials,
    extraCosts,
    extraCostsTotal,
    resolvedPayments,
    totalPaidCOP,
  } = analysis;
  const allocation = {
    subtotal: analysis.subtotalCOP,
    extraCostsAmount: extraCostsTotal,
    total: analysis.totalCOP,
  };

  if (blocked) {
    return {
      status: "blocked",
      draftId: null,
      kind: "purchase",
      missing,
      resolved: { totalCOP: allocation.total },
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  const isReady =
    missing.length === 0 &&
    Boolean(resolvedProvider) &&
    Boolean(purchaseDateObj) &&
    resolvedLines.length > 0;

  const occurredAtDate = purchaseDateObj ?? new Date();
  const occurredAtKey = bogotaDateKey(occurredAtDate);
  const occurredAtHuman = formatBogotaHumanDate(occurredAtDate);

  const escalation = await evaluateConfirmationWithPolicy({
    amountCOP: allocation.total,
    occurredAt: occurredAtDate,
    createsNewEntity,
  });

  const primaryAccountName =
    resolvedPayments.length === 1
      ? resolvedPayments[0].accountName
      : resolvedPayments.length > 1
        ? resolvedPayments.map((p) => p.accountName).join(" + ")
        : null;

  const resolvedPayload: Record<string, unknown> = {
    provider: resolvedProvider,
    purchaseDateBogota: occurredAtKey,
    occurredAtIso: occurredAtDate.toISOString(),
    invoiceNumber: rawInvoice,
    notes: input.notes?.trim() || null,
    lines: resolvedLines,
    extraCosts,
    payments: resolvedPayments,
    subtotalCOP: Math.round(allocation.subtotal),
    extraCostsCOP: Math.round(allocation.extraCostsAmount),
    totalCOP: Math.round(allocation.total),
    totalPaidCOP,
  };

  const preview =
    isReady && resolvedProvider
      ? {
          summary: `Registrar compra a ${resolvedProvider.name} por ${fmtCOP(allocation.total)} (${resolvedLines.length} línea(s), pagado ${fmtCOP(totalPaidCOP)}) el ${occurredAtHuman} (${occurredAtKey}).`,
          effects: [
            `Factura: ${rawInvoice ?? "Asignación automática FIC-XXXXXXX"}`,
            ...resolvedLines.map(
              (l) =>
                `Inventario +${l.quantity} ${l.productName} (${l.condition}, costo base ${fmtCOP(l.unitCostCOP)}${l.warrantyMonths !== null ? `, garantía ${l.warrantyMonths} mes(es)` : ""}${l.isSerialized ? (l.useProvisionalSerials ? ", serial provisional SN-FIC-XXXXXX asignado al confirmar" : `, serial ${l.serialNumbers.join(", ")}`) : ""})`,
            ),
            ...(resolvedLines.some((l) => l.isSerialized)
              ? ["El recibo de commit_draft devuelve el productItemId de cada unidad para usarlo en prepare_sale / prepare_layaway."]
              : []),
            ...(extraCosts.length > 0
              ? [`Costos aterrizados prorrateados: ${fmtCOP(extraCostsTotal)}`]
              : []),
            ...(resolvedPayments.length > 0
              ? resolvedPayments.map((p) => `Egreso caja: -${fmtCOP(p.amountCOP)} desde ${p.accountName}`)
              : ["Compra 100% a crédito (sin movimiento de caja)"]),
          ],
          occurredAtHuman,
        }
      : null;

  const expectedSummary =
    isReady && resolvedProvider
      ? {
          amountCOP: Math.round(allocation.total),
          counterpartyName: resolvedProvider.name,
          accountName: primaryAccountName,
          occurredAt: occurredAtKey,
        }
      : null;

  const fingerprint = computeTargetFingerprint({
    kind: "purchase",
    explicitSerials: allExplicitSerials.sort(),
    accounts: resolvedPayments.map((p) => p.accountId).sort(),
  });

  const saved = await upsertAgentDraft({
    draftId: input.draftId,
    kind: "purchase",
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
    kind: "purchase",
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

// ── 2. PREPARE EXPENSE ──────────────────────────────────────────────

export interface PrepareExpenseInput {
  draftId?: string;
  amountCOP: number;
  description: string;
  categoryId?: string;
  categoryName?: string;
  accountId?: string;
  accountHint?: string;
  paymentMethod?: PaymentMethod;
  occurredAt?: string;
  referenceCode?: string;
}

export async function prepareExpenseDraft(
  input: PrepareExpenseInput,
  actor: McpActor,
): Promise<PrepareDraftResponse> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];
  const createsNewEntity: string[] = [];
  const extraReasons: string[] = [];

  const occurredAtDate = input.occurredAt ? parseBogotaIsoDate(input.occurredAt) : null;
  if (!occurredAtDate) {
    missing.push({
      field: "occurredAt",
      question: "¿En qué fecha real ocurrió el gasto? (YYYY-MM-DD)",
    });
  }

  // R-GAS-02: advertencia de regalo ya incluido en costo
  if (/(regalo|obsequio|cortes[ií]a|funda gratis|vidrio gratis)/i.test(input.description)) {
    const warnMsg =
      "Posible regalo/obsequio (R-GAS-02): si este costo ya se sumó al costo de un equipo, debe registrarse como ajuste de caja y NO como gasto.";
    checks.push({ rule: "R-GAS-02", result: "warn", detail: warnMsg });
    extraReasons.push(warnMsg);
  }

  // Categoría (R-GAS-01)
  let resolvedCat: { id: string | null; name: string; isNew: boolean } | null = null;
  const allCats = await db.select().from(expenseCategories);
  if (input.categoryId) {
    const found = allCats.find((c) => c.id === input.categoryId);
    if (!found) {
      missing.push({
        field: "categoryName",
        question: "La categoría indicada no existe. Elige una existente o escribe el nombre de la nueva:",
        options: allCats.map((c) => c.name),
      });
    } else {
      resolvedCat = { id: found.id, name: found.name, isNew: false };
    }
  } else if (input.categoryName?.trim()) {
    const found = allCats.find(
      (c) => c.name.trim().toLowerCase() === input.categoryName!.trim().toLowerCase(),
    );
    if (found) {
      resolvedCat = { id: found.id, name: found.name, isNew: false };
    } else {
      resolvedCat = { id: null, name: input.categoryName.trim(), isNew: true };
      createsNewEntity.push(`categoría de gasto "${resolvedCat.name}"`);
    }
  } else {
    missing.push({
      field: "categoryName",
      question: "¿A qué categoría corresponde este gasto? (R-GAS-01)",
      options: allCats.map((c) => c.name),
    });
  }

  // Cuenta (R-CAJ-01, R-CAJ-02)
  const { accounts } = await getCashAccountsWithBalance();
  const accMatch = matchCashAccountFromList(accounts, input.accountId ?? input.accountHint);
  if (accMatch.status !== "matched" || !accMatch.account) {
    missing.push({
      field: "accountId",
      question:
        accMatch.status === "ambiguous"
          ? `"${input.accountHint}" es ambiguo (R-CAJ-01). Elige la cuenta con titular:`
          : "¿De qué cuenta salió el dinero para este gasto?",
      options: accMatch.candidates.map((a) => a.name),
    });
  } else if (accMatch.account.balance < input.amountCOP) {
    checks.push({
      rule: "R-CAJ-02",
      result: "fail",
      detail: `Fondos insuficientes en "${accMatch.account.name}": saldo ${fmtCOP(accMatch.account.balance)}, gasto ${fmtCOP(input.amountCOP)}.`,
    });
    return {
      status: "blocked",
      draftId: null,
      kind: "expense",
      missing,
      resolved: {},
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  } else {
    checks.push({
      rule: "R-CAJ-02",
      result: "pass",
      detail: `Cuenta "${accMatch.account.name}" tiene saldo suficiente (${fmtCOP(accMatch.account.balance)}).`,
    });
  }

  const isReady =
    missing.length === 0 &&
    Boolean(resolvedCat) &&
    Boolean(accMatch.account) &&
    Boolean(occurredAtDate);

  const occurredAtKey = occurredAtDate ? bogotaDateKey(occurredAtDate) : null;
  const occurredAtHuman = occurredAtDate ? formatBogotaHumanDate(occurredAtDate) : "";

  const escalation = occurredAtDate
    ? await evaluateConfirmationWithPolicy({
        amountCOP: input.amountCOP,
        occurredAt: occurredAtDate,
        createsNewEntity,
        extraReasons,
      })
    : { requiresUserConfirmation: false, reasons: [] };

  const paymentMethod: PaymentMethod =
    input.paymentMethod ??
    (accMatch.account ? defaultMethodForAccountType(accMatch.account.type) : "cash");

  const resolvedPayload: Record<string, unknown> = {
    amountCOP: Math.round(input.amountCOP),
    description: input.description.trim(),
    category: resolvedCat,
    accountId: accMatch.account?.id ?? null,
    accountName: accMatch.account?.name ?? null,
    paymentMethod,
    occurredAtBogota: occurredAtKey,
    occurredAtIso: occurredAtDate?.toISOString() ?? null,
    referenceCode: input.referenceCode?.trim() || null,
  };

  const preview =
    isReady && resolvedCat && accMatch.account && occurredAtKey
      ? {
          summary: `Registrar gasto "${input.description.trim()}" (${resolvedCat.name}) por ${fmtCOP(input.amountCOP)} desde "${accMatch.account.name}" el ${occurredAtHuman} (${occurredAtKey}).`,
          effects: [
            `Gasto en categoría ${resolvedCat.name}: ${fmtCOP(input.amountCOP)}`,
            `Egreso de caja: -${fmtCOP(input.amountCOP)} en ${accMatch.account.name} (${occurredAtKey})`,
          ],
          occurredAtHuman,
        }
      : null;

  const expectedSummary =
    isReady && resolvedCat && accMatch.account && occurredAtKey
      ? {
          amountCOP: Math.round(input.amountCOP),
          counterpartyName: resolvedCat.name,
          accountName: accMatch.account.name,
          occurredAt: occurredAtKey,
        }
      : null;

  const saved = await upsertAgentDraft({
    draftId: input.draftId,
    kind: "expense",
    status: isReady ? "ready" : "needs_info",
    actor,
    inputPayload: input as unknown as Record<string, unknown>,
    resolvedPayload,
    previewPayload: preview,
    checksPayload: checks,
    missingPayload: missing,
    targetFingerprint: accMatch.account
      ? computeTargetFingerprint({ kind: "expense", accountId: accMatch.account.id })
      : null,
    expectedSummary,
    requiresUserConfirmation: escalation.requiresUserConfirmation,
    confirmationReasons: escalation.reasons,
  });

  return {
    status: isReady ? "ready" : "needs_info",
    draftId: saved.id,
    kind: "expense",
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

// ── 3. PREPARE CASH TRANSFER ────────────────────────────────────────

export interface PrepareCashTransferInput {
  draftId?: string;
  fromAccountId?: string;
  fromAccountHint?: string;
  toAccountId?: string;
  toAccountHint?: string;
  amountCOP: number;
  occurredAt?: string;
  notes?: string;
}

export async function prepareCashTransferDraft(
  input: PrepareCashTransferInput,
  actor: McpActor,
): Promise<PrepareDraftResponse> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];

  const occurredAtDate = input.occurredAt ? parseBogotaIsoDate(input.occurredAt) : null;
  if (!occurredAtDate) {
    missing.push({
      field: "occurredAt",
      question: "¿En qué fecha real ocurrió el traslado? (YYYY-MM-DD)",
    });
  }

  const { accounts } = await getCashAccountsWithBalance();
  const fromMatch = matchCashAccountFromList(
    accounts,
    input.fromAccountId ?? input.fromAccountHint,
  );
  const toMatch = matchCashAccountFromList(
    accounts,
    input.toAccountId ?? input.toAccountHint,
  );

  if (fromMatch.status !== "matched" || !fromMatch.account) {
    missing.push({
      field: "fromAccountId",
      question: "¿De qué cuenta (banco y titular) sale el traslado?",
      options: fromMatch.candidates.map((a) => a.name),
    });
  }
  if (toMatch.status !== "matched" || !toMatch.account) {
    missing.push({
      field: "toAccountId",
      question: "¿A qué cuenta (banco y titular) ingresa el traslado?",
      options: toMatch.candidates.map((a) => a.name),
    });
  }

  if (fromMatch.account && toMatch.account && fromMatch.account.id === toMatch.account.id) {
    checks.push({
      rule: "R-CAJ-01",
      result: "fail",
      detail: "La cuenta origen y la cuenta destino no pueden ser la misma.",
    });
    return {
      status: "blocked",
      draftId: null,
      kind: "cash_transfer",
      missing,
      resolved: {},
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  if (fromMatch.account && fromMatch.account.balance < input.amountCOP) {
    checks.push({
      rule: "R-CAJ-02",
      result: "fail",
      detail: `Fondos insuficientes en "${fromMatch.account.name}": saldo ${fmtCOP(fromMatch.account.balance)}, traslado ${fmtCOP(input.amountCOP)}.`,
    });
    return {
      status: "blocked",
      draftId: null,
      kind: "cash_transfer",
      missing,
      resolved: {},
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  const isReady =
    missing.length === 0 &&
    Boolean(fromMatch.account) &&
    Boolean(toMatch.account) &&
    Boolean(occurredAtDate);

  const occurredAtKey = occurredAtDate ? bogotaDateKey(occurredAtDate) : null;
  const occurredAtHuman = occurredAtDate ? formatBogotaHumanDate(occurredAtDate) : "";

  const escalation = occurredAtDate
    ? await evaluateConfirmationWithPolicy({
        amountCOP: input.amountCOP,
        occurredAt: occurredAtDate,
      })
    : { requiresUserConfirmation: false, reasons: [] };

  const resolvedPayload: Record<string, unknown> = {
    fromAccountId: fromMatch.account?.id ?? null,
    fromAccountName: fromMatch.account?.name ?? null,
    toAccountId: toMatch.account?.id ?? null,
    toAccountName: toMatch.account?.name ?? null,
    amountCOP: Math.round(input.amountCOP),
    occurredAtBogota: occurredAtKey,
    occurredAtIso: occurredAtDate?.toISOString() ?? null,
    notes: input.notes?.trim() || null,
  };

  const preview =
    isReady && fromMatch.account && toMatch.account && occurredAtKey
      ? {
          summary: `Trasladar ${fmtCOP(input.amountCOP)} de "${fromMatch.account.name}" hacia "${toMatch.account.name}" el ${occurredAtHuman} (${occurredAtKey}).`,
          effects: [
            `Egreso: -${fmtCOP(input.amountCOP)} de ${fromMatch.account.name}`,
            `Ingreso: +${fmtCOP(input.amountCOP)} en ${toMatch.account.name}`,
          ],
          occurredAtHuman,
        }
      : null;

  const expectedSummary =
    isReady && fromMatch.account && toMatch.account && occurredAtKey
      ? {
          amountCOP: Math.round(input.amountCOP),
          counterpartyName: toMatch.account.name,
          accountName: fromMatch.account.name,
          occurredAt: occurredAtKey,
        }
      : null;

  const saved = await upsertAgentDraft({
    draftId: input.draftId,
    kind: "cash_transfer",
    status: isReady ? "ready" : "needs_info",
    actor,
    inputPayload: input as unknown as Record<string, unknown>,
    resolvedPayload,
    previewPayload: preview,
    checksPayload: checks,
    missingPayload: missing,
    targetFingerprint:
      fromMatch.account && toMatch.account
        ? computeTargetFingerprint({
            kind: "cash_transfer",
            from: fromMatch.account.id,
            to: toMatch.account.id,
          })
        : null,
    expectedSummary,
    requiresUserConfirmation: escalation.requiresUserConfirmation,
    confirmationReasons: escalation.reasons,
  });

  return {
    status: isReady ? "ready" : "needs_info",
    draftId: saved.id,
    kind: "cash_transfer",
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

// ── Ejecución compartida de compras (prepare_purchase y prepare_purchase_and_sell) ──

export interface ExecutedPurchaseLine {
  productId: string;
  productName: string;
  isSerialized: boolean;
  quantity: number;
  /** Unidades físicas creadas (vacío en líneas no serializadas). */
  units: Array<{ productItemId: string; serialNumber: string | null }>;
}

export interface ExecutedPurchase {
  purchaseId: string;
  invoiceNumber: string;
  lines: ExecutedPurchaseLine[];
}

/**
 * Re-valida dentro de la transacción del commit lo que pudo cambiar desde el
 * borrador: saldos de las cuentas origen (R-CAJ-02) y unicidad de seriales
 * (R-INV-02). `incomingByAccount` suma el dinero que entra en la misma operación.
 */
export async function verifyResolvedPurchase(
  tx: DbTx,
  r: ResolvedPurchasePayload,
  incomingByAccount?: Map<string, number>,
): Promise<
  { ok: true } | { ok: false; stale: false; ruleId: string; reason: string }
> {
  const neededByAcc = new Map<string, number>();
  for (const p of r.payments ?? []) {
    neededByAcc.set(p.accountId, (neededByAcc.get(p.accountId) ?? 0) + p.amountCOP);
  }
  for (const [accId, needed] of neededByAcc.entries()) {
    const bal = await getCashAccountBalance(accId, tx);
    const incoming = incomingByAccount?.get(accId) ?? 0;
    if (bal.balance + incoming < needed) {
      return {
        ok: false,
        stale: false,
        ruleId: "R-CAJ-02",
        reason: `Fondos insuficientes en "${bal.account.name}" (${fmtCOP(bal.balance)}${incoming > 0 ? ` + ingreso del cliente ${fmtCOP(incoming)}` : ""} < ${fmtCOP(needed)}).`,
      };
    }
  }

  const serials = (r.lines ?? []).flatMap((l) => l.serialNumbers);
  if (serials.length > 0) {
    const dupes = await tx
      .select({ serialNumber: productItems.serialNumber })
      .from(productItems)
      .where(inArray(productItems.serialNumber, serials));
    if (dupes.length > 0) {
      return {
        ok: false,
        stale: false,
        ruleId: "R-INV-02",
        reason: `Serial(es) ya existentes en inventario: ${dupes.map((d) => d.serialNumber).join(", ")}.`,
      };
    }
  }

  return { ok: true };
}

/**
 * Registra la compra resuelta dentro de `tx`: proveedor y productos nuevos,
 * seriales provisionales, factura FIC- si falta, pagos divididos. Devuelve las
 * unidades físicas creadas por línea para llevarlas a venta o crédito.
 */
export async function executeResolvedPurchase(
  tx: DbTx,
  r: ResolvedPurchasePayload,
  ctx: ServiceContext,
  idempotencyKey: string,
): Promise<ExecutedPurchase> {
  // 1. Proveedor (crear si es nuevo)
  let providerId = r.provider.id;
  if (!providerId) {
    const [newProv] = await tx
      .insert(providers)
      .values({
        name: r.provider.name,
        phone: r.provider.phone,
      })
      .returning();
    providerId = newProv.id;
  }

  // 2. Productos nuevos (R-INV-05) y seriales provisionales (R-INV-02)
  const purchaseDetailsInput = [];
  const lineProductIds: string[] = [];
  for (const line of r.lines) {
    let productId = line.productId;
    if (!productId && line.newProduct) {
      let [cat] = await tx
        .select()
        .from(categories)
        .where(ilike(categories.name, line.newProduct.categoryName.trim()))
        .limit(1);
      if (!cat) {
        [cat] = await tx
          .insert(categories)
          .values({ name: line.newProduct.categoryName.trim() })
          .returning();
      }
      const sku = generateProductSku(cat.name, line.newProduct.name);
      const createdProd = await createProduct(
        {
          name: line.newProduct.name.trim(),
          categoryId: cat.id,
          price: line.newProduct.suggestedPriceCOP.toString(),
          isSerialized: line.newProduct.isSerialized,
          warrantyMonths: line.newProduct.warrantyMonths ?? 3,
          sku,
        },
        tx,
      );
      productId = createdProd.id;
    }
    if (!productId) {
      throw new Error(`La línea "${line.productName}" no tiene producto ni datos para crearlo.`);
    }
    lineProductIds.push(productId);

    const serials =
      line.isSerialized && line.useProvisionalSerials
        ? await getNextFictitiousSerials(line.quantity, tx)
        : line.serialNumbers;

    purchaseDetailsInput.push({
      productId,
      quantity: line.quantity,
      unitCost: line.unitCostCOP,
      serialNumbers: line.isSerialized ? serials : undefined,
      barcodes: !line.isSerialized ? line.barcodes : undefined,
      condition: line.condition,
      warrantyMonths: line.warrantyMonths,
      conditionDetails: line.conditionDetails,
      notes: line.notes,
    });
  }

  // 3. Factura provisional FIC-XXXXXXX si no hay factura legal (R-COM-02)
  const invoiceNumber = r.invoiceNumber || (await getNextFictitiousInvoiceNumber(tx));

  // 4. Crear compra con el primer pago (o a crédito si 0 pagos)
  const firstPayment = r.payments[0];
  const purchase = await PurchaseService.createPurchase(
    {
      idempotencyKey,
      providerId,
      purchaseDate: ctx.occurredAt,
      invoiceNumber,
      notes: r.notes ?? undefined,
      details: purchaseDetailsInput,
      extraCosts: r.extraCosts,
      amountPaid: firstPayment ? firstPayment.amountCOP : 0,
      accountId: firstPayment ? firstPayment.accountId : null,
      paymentMethod: firstPayment ? firstPayment.paymentMethod : "transfer",
      referenceCode: firstPayment?.referenceCode,
      userId: ctx.actor!.userId,
    },
    ctx,
  );

  // 5. Pagos adicionales desde otras cuentas en la MISMA transacción (R-COM-05)
  for (let i = 1; i < r.payments.length; i++) {
    const pay = r.payments[i];
    await PurchaseService.registerPurchasePayment(
      {
        purchaseId: purchase.id,
        amount: pay.amountCOP,
        accountId: pay.accountId,
        paymentMethod: pay.paymentMethod,
        referenceCode: pay.referenceCode,
        notes: `Pago dividido #${i + 1} de compra ${invoiceNumber}`,
        idempotencyKey: `${idempotencyKey}:split:${i}`,
        userId: ctx.actor!.userId,
        occurredAt: ctx.occurredAt,
      },
      ctx,
    );
  }

  // 6. Unidades físicas creadas: el agente necesita el productItemId (no el
  // productId del catálogo) para llevar la unidad exacta a venta o crédito.
  const unitRows = await tx
    .select({
      productId: purchaseDetails.productId,
      productItemId: purchaseDetails.productItemId,
      serialNumber: purchaseDetails.serialNumber,
    })
    .from(purchaseDetails)
    .where(
      and(
        eq(purchaseDetails.purchaseId, purchase.id),
        isNotNull(purchaseDetails.productItemId),
      ),
    )
    .orderBy(asc(purchaseDetails.serialNumber));

  const consumed = new Set<string>();
  const lines: ExecutedPurchaseLine[] = r.lines.map((line, idx) => {
    const productId = lineProductIds[idx];
    if (!line.isSerialized) {
      return {
        productId,
        productName: line.productName,
        isSerialized: false,
        quantity: line.quantity,
        units: [],
      };
    }
    const candidates = unitRows.filter(
      (u) => u.productId === productId && u.productItemId && !consumed.has(u.productItemId),
    );
    // Seriales explícitos primero; los provisionales salen en orden de consecutivo.
    const explicit = new Set(line.serialNumbers);
    const ordered = [
      ...candidates.filter((u) => u.serialNumber && explicit.has(u.serialNumber)),
      ...candidates.filter((u) => !u.serialNumber || !explicit.has(u.serialNumber)),
    ].slice(0, line.quantity);
    for (const u of ordered) consumed.add(u.productItemId!);
    return {
      productId,
      productName: line.productName,
      isSerialized: true,
      quantity: line.quantity,
      units: ordered.map((u) => ({
        productItemId: u.productItemId!,
        serialNumber: u.serialNumber,
      })),
    };
  });

  return { purchaseId: purchase.id, invoiceNumber, lines };
}

/** Líneas del recibo de una compra, incluidas las unidades con su productItemId. */
export function formatPurchaseReceipt(
  r: ResolvedPurchasePayload,
  res: ExecutedPurchase,
): string[] {
  const units = res.lines.flatMap((l) =>
    l.units.map(
      (u) => `- ${l.productName} · serial ${u.serialNumber ?? "—"} · productItemId ${u.productItemId}`,
    ),
  );
  return [
    `Compra registrada (${res.invoiceNumber})`,
    `Proveedor: ${r.provider.name}`,
    `Total aterrizado: ${fmtCOP(r.totalCOP)}`,
    `Pagos: ${r.payments.length > 0 ? r.payments.map((p) => `${p.accountName} ${fmtCOP(p.amountCOP)}`).join(" + ") : "A crédito ($0 pagado)"}`,
    `Fecha: ${formatBogotaHumanDate(r.purchaseDateBogota)} (${r.purchaseDateBogota})`,
    ...(units.length > 0
      ? ["Unidades creadas (usa productItemId en prepare_sale / prepare_layaway):", ...units]
      : []),
  ];
}

// ── Commit Executors (Stage 6) ──────────────────────────────────────

let stage6Registered = false;

export function registerOperationCommitExecutors(): void {
  if (stage6Registered) return;
  stage6Registered = true;

  // 1. Purchase executor
  registerDraftCommitExecutor("purchase", {
    verifyBeforeCommit: async (tx, draft) =>
      verifyResolvedPurchase(tx, draft.resolvedPayload as unknown as ResolvedPurchasePayload),
    execute: async (tx, draft, ctx) => {
      const r = draft.resolvedPayload as unknown as ResolvedPurchasePayload;
      const res = await executeResolvedPurchase(tx, r, ctx, draft.id);
      const receipt = formatPurchaseReceipt(r, res).join("\n");

      return {
        entityType: "purchase",
        entityId: res.purchaseId,
        receipt,
        auditAction: "mcp.purchase.create",
        auditChanges: {
          invoiceNumber: { old: null, new: res.invoiceNumber },
          totalCOP: { old: null, new: r.totalCOP },
          provider: { old: null, new: r.provider.name },
        },
        revalidate: ["purchases", "inventory", "cash"],
      };
    },
  });

  // 2. Expense executor
  registerDraftCommitExecutor("expense", {
    verifyBeforeCommit: async (tx, draft) => {
      const r = draft.resolvedPayload as { accountId: string; amountCOP: number };
      const bal = await getCashAccountBalance(r.accountId, tx);
      if (bal.balance < r.amountCOP) {
        return {
          ok: false,
          stale: false,
          ruleId: "R-CAJ-02",
          reason: `Saldo insuficiente en "${bal.account.name}" (${fmtCOP(bal.balance)} < ${fmtCOP(r.amountCOP)}).`,
        };
      }
      return { ok: true };
    },
    execute: async (tx, draft, ctx) => {
      const r = draft.resolvedPayload as {
        amountCOP: number;
        description: string;
        category: { id: string | null; name: string; isNew: boolean };
        accountId: string;
        accountName: string;
        paymentMethod: PaymentMethod;
        occurredAtBogota: string;
        referenceCode: string | null;
      };

      let categoryId = r.category.id;
      if (!categoryId) {
        const createdCat = await createExpenseCategory({ name: r.category.name }, ctx);
        categoryId = createdCat.id;
      }

      const expense = await createExpense(
        {
          amount: r.amountCOP,
          description: r.description,
          categoryId,
          paymentMethod: r.paymentMethod,
          date: ctx.occurredAt,
          accountId: r.accountId,
          referenceCode: r.referenceCode ?? undefined,
          userId: ctx.actor!.userId,
        },
        ctx,
      );

      const receipt = [
        `Gasto registrado`,
        `Concepto: ${r.description} (${r.category.name})`,
        `Monto: ${fmtCOP(r.amountCOP)}`,
        `Cuenta: ${r.accountName} (${r.paymentMethod})`,
        `Fecha: ${formatBogotaHumanDate(r.occurredAtBogota)} (${r.occurredAtBogota})`,
      ].join("\n");

      return {
        entityType: "expense",
        entityId: expense.id,
        receipt,
        auditAction: "mcp.expense.create",
        auditChanges: {
          amountCOP: { old: null, new: r.amountCOP },
          description: { old: null, new: r.description },
          category: { old: null, new: r.category.name },
        },
        revalidate: ["expenses", "cash"],
      };
    },
  });

  // 3. Cash transfer executor
  registerDraftCommitExecutor("cash_transfer", {
    verifyBeforeCommit: async (tx, draft) => {
      const r = draft.resolvedPayload as { fromAccountId: string; amountCOP: number };
      const bal = await getCashAccountBalance(r.fromAccountId, tx);
      if (bal.balance < r.amountCOP) {
        return {
          ok: false,
          stale: false,
          ruleId: "R-CAJ-02",
          reason: `Saldo insuficiente en "${bal.account.name}" (${fmtCOP(bal.balance)} < ${fmtCOP(r.amountCOP)}).`,
        };
      }
      return { ok: true };
    },
    execute: async (_tx, draft, ctx) => {
      const r = draft.resolvedPayload as {
        fromAccountId: string;
        fromAccountName: string;
        toAccountId: string;
        toAccountName: string;
        amountCOP: number;
        occurredAtBogota: string;
        notes: string | null;
      };

      const res = await createCashTransfer(
        {
          fromAccountId: r.fromAccountId,
          toAccountId: r.toAccountId,
          amount: r.amountCOP,
          notes: r.notes ?? undefined,
          createdBy: ctx.actor?.userId,
          occurredAt: ctx.occurredAt,
        },
        ctx,
      );

      const receipt = [
        `Traslado entre cuentas registrado`,
        `Origen: ${r.fromAccountName}`,
        `Destino: ${r.toAccountName}`,
        `Monto: ${fmtCOP(r.amountCOP)}`,
        `Fecha: ${formatBogotaHumanDate(r.occurredAtBogota)} (${r.occurredAtBogota})`,
      ].join("\n");

      return {
        entityType: "cash_transfer",
        entityId: res.transfer.id,
        receipt,
        auditAction: "mcp.cash_transfer.create",
        auditChanges: {
          fromAccount: { old: null, new: r.fromAccountName },
          toAccount: { old: null, new: r.toAccountName },
          amountCOP: { old: null, new: r.amountCOP },
        },
        revalidate: ["cash"],
      };
    },
  });
}
