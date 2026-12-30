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
import {
  analyzePurchase,
  buildResolvedPurchasePayload,
  executeResolvedPurchase,
  formatPurchaseReceipt,
  verifyResolvedPurchase,
  type PreparePurchaseInput,
  type PreparePurchaseLineInput,
  type PreparePurchasePaymentSplit,
  type ResolvedPurchasePayload,
} from "./agent-operations-service";
import {
  ensureAgentCustomer,
  describeCreditRate,
  fmtRate,
  priceFromAgreedInstallment,
  resolveCustomerSpec,
  type ResolvedCustomer,
} from "./agent-sales-service";
import { getCashAccountsWithBalance } from "./cash-service";
import { matchCashAccountFromList } from "./agent-query-service";
import { getCreditPolicies } from "./policy-service";
import { processSale } from "./pos-service";
import { createLayaway } from "./layaway-service";
import {
  isDraftRateCurrent,
  resolveCreditRate,
  type CreditRateSource,
} from "@/lib/credit/rate";
import { simulateCredit } from "@/lib/credit/simulator";
import { bogotaDateKey } from "@/lib/credit/daily-board";
import { formatBogotaHumanDate, parseBogotaIsoDate } from "@/mcp/sanitize";
import type { PaymentMethod } from "@/constants/payment-methods";
import type { SaleItem } from "@/lib/validators/pos-validator";
import type { McpActor } from "@/mcp/actor";

/**
 * Compra a proveedor + entrega al cliente en UNA sola transacción.
 *
 * Es el flujo repetitivo del negocio: se compra un equipo (nuevo o usado, de
 * cualquier tipo) para un cliente concreto y en el mismo acto se le vende de
 * contado, a crédito o queda apartado. Si cualquier paso falla no queda nada
 * registrado: ni la compra, ni la unidad, ni el egreso, ni la venta/crédito.
 */

export type PurchaseAndSellMode = "contado" | "credito" | "sin_interes";

export interface PurchaseAndSellLineInput extends PreparePurchaseLineInput {
  /** Precio unitario de contado al cliente. */
  salePriceCOP?: number;
}

export interface PreparePurchaseAndSellInput {
  draftId?: string;
  mode: PurchaseAndSellMode;
  /** Fecha real de la compra y de la entrega (YYYY-MM-DD, Bogotá). */
  date?: string;
  // Compra
  providerId?: string;
  providerName?: string;
  providerPhone?: string;
  invoiceNumber?: string;
  purchaseNotes?: string;
  lines: PurchaseAndSellLineInput[];
  extraCosts?: PreparePurchaseInput["extraCosts"];
  purchasePayments?: PreparePurchasePaymentSplit[];
  gmfConfirmed?: boolean;
  // Cliente
  customerId?: string;
  customerName?: string;
  customerDocument?: string;
  customerPhone?: string;
  // Contado
  salePayments?: Array<{
    accountId?: string;
    accountHint?: string;
    amountCOP: number;
    method?: PaymentMethod;
    referenceCode?: string;
    notes?: string;
  }>;
  // Crédito / apartado
  initialDepositCOP?: number;
  depositAccountId?: string;
  depositAccountHint?: string;
  depositPaymentMethod?: PaymentMethod;
  depositReferenceCode?: string;
  termMonths?: number;
  agreedInstallmentCOP?: number;
  /** Tasa pactada por el socio (fracción, > 0.03). Omitida = sugerida por política (R-CRE-02). */
  requestedMonthlyRate?: number;
  expiresAt?: string;
}

interface ResolvedSalePayment {
  accountId: string;
  accountName: string;
  method: PaymentMethod;
  amountCOP: number;
  referenceCode?: string;
  notes?: string;
}

interface ResolvedPurchaseAndSell {
  mode: PurchaseAndSellMode;
  occurredAtIso: string;
  occurredAtBogota: string;
  purchase: ResolvedPurchasePayload;
  /** Precio unitario de venta por línea de compra (mismo orden). */
  salePrices: number[];
  totalSaleCOP: number;
  grossMarginCOP: number;
  customer: ResolvedCustomer;
  salePayments: ResolvedSalePayment[];
  initialDepositCOP: number;
  depositAccountId: string | null;
  depositAccountName: string | null;
  depositPaymentMethod: PaymentMethod;
  depositReferenceCode: string | null;
  monthlyRate: number | null;
  rateSource?: CreditRateSource | null;
  termMonths: number | null;
  installmentCOP: number | null;
  totalPayableCOP: number | null;
  expiresAtIso: string | null;
  incomingByAccount: Record<string, number>;
}

function fmtCOP(amount: number): string {
  return `$${Math.round(amount).toLocaleString("es-CO")} COP`;
}

function defaultMethodForAccountType(type: string): PaymentMethod {
  if (type === "cash") return "cash";
  if (type === "wallet") return "wallet";
  if (type === "card_processor") return "card";
  return "transfer";
}

const MODE_LABEL: Record<PurchaseAndSellMode, string> = {
  contado: "venta de contado",
  credito: "crédito",
  sin_interes: "apartado sin interés",
};

export async function preparePurchaseAndSellDraft(
  input: PreparePurchaseAndSellInput,
  actor: McpActor,
): Promise<PrepareDraftResponse> {
  const checks: RuleCheckItem[] = [];
  const missing: DraftMissingItem[] = [];
  const createsNewEntity: string[] = [];
  let blocked = false;
  const isLayaway = input.mode !== "contado";
  const policy = await getCreditPolicies();
  const rate = resolveCreditRate(input.requestedMonthlyRate, policy.monthlyRate);
  const rateInfo = describeCreditRate(rate, policy.monthlyRate);

  // ── A. Dinero que entra del cliente (también puede pagar al proveedor) ──
  const { accounts } = await getCashAccountsWithBalance();
  const incomingByAccount = new Map<string, number>();
  const addIncoming = (accountId: string, amount: number) =>
    incomingByAccount.set(accountId, (incomingByAccount.get(accountId) ?? 0) + amount);

  const salePayments: ResolvedSalePayment[] = [];
  let depositAccount: { id: string; name: string; type: string } | null = null;
  const initialDepositCOP =
    input.initialDepositCOP === undefined ? null : Math.round(input.initialDepositCOP);

  if (input.mode === "contado") {
    if (!input.salePayments || input.salePayments.length === 0) {
      missing.push({
        field: "salePayments",
        question: "¿Cómo pagó el cliente? Indica monto y cuenta destino de cada pago (R-VEN-03).",
      });
    }
    for (const [idx, pay] of (input.salePayments ?? []).entries()) {
      const match = matchCashAccountFromList(accounts, pay.accountId ?? pay.accountHint);
      if (match.status !== "matched" || !match.account) {
        missing.push({
          field: `salePayments[${idx}].accountId`,
          question:
            match.status === "ambiguous"
              ? `Pago del cliente #${idx + 1}: "${pay.accountHint}" es ambiguo (R-CAJ-01). Elige la cuenta con titular:`
              : `Pago del cliente #${idx + 1}: ¿a qué cuenta ingresan los ${fmtCOP(pay.amountCOP)}?`,
          options: match.candidates.map((a) => a.name),
        });
        continue;
      }
      const amountCOP = Math.round(pay.amountCOP);
      salePayments.push({
        accountId: match.account.id,
        accountName: match.account.name,
        method: pay.method ?? defaultMethodForAccountType(match.account.type),
        amountCOP,
        referenceCode: pay.referenceCode?.trim() || undefined,
        notes: pay.notes?.trim() || undefined,
      });
      addIncoming(match.account.id, amountCOP);
    }
  } else if (initialDepositCOP === null) {
    missing.push({
      field: "initialDepositCOP",
      question:
        "¿Cuánto pagó realmente el cliente como cuota inicial/abono? Usa 0 solo si confirmó que no hubo anticipo.",
    });
  } else if (initialDepositCOP > 0) {
    const match = matchCashAccountFromList(
      accounts,
      input.depositAccountId ?? input.depositAccountHint,
    );
    if (match.status !== "matched" || !match.account) {
      missing.push({
        field: "depositAccountId",
        question:
          match.status === "ambiguous"
            ? `"${input.depositAccountHint}" es ambiguo (R-CAJ-01). Elige la cuenta con titular:`
            : `¿A qué cuenta ingresó el abono inicial de ${fmtCOP(initialDepositCOP)}?`,
        options: match.candidates.map((a) => a.name),
      });
    } else {
      depositAccount = { id: match.account.id, name: match.account.name, type: match.account.type };
      addIncoming(match.account.id, initialDepositCOP);
    }
  }

  // ── B. Compra (mismas reglas que prepare_purchase) ──
  const purchaseInput: PreparePurchaseInput = {
    providerId: input.providerId,
    providerName: input.providerName,
    providerPhone: input.providerPhone,
    purchaseDate: input.date,
    invoiceNumber: input.invoiceNumber,
    notes: input.purchaseNotes,
    lines: (input.lines ?? []).map((line) => {
      const { salePriceCOP: _salePrice, ...purchaseLine } = line;
      void _salePrice;
      return purchaseLine;
    }),
    extraCosts: input.extraCosts,
    payments: input.purchasePayments,
    gmfConfirmed: input.gmfConfirmed,
  };
  const purchase = await analyzePurchase(purchaseInput, { incomingByAccount });
  checks.push(...purchase.checks);
  missing.push(
    ...purchase.missing.map((m) => ({
      ...m,
      field: m.field.replace(/^payments/, "purchasePayments").replace(/^purchaseDate$/, "date"),
    })),
  );
  createsNewEntity.push(...purchase.createsNewEntity);
  if (purchase.blocked) blocked = true;

  const occurredAt = purchase.purchaseDateObj;
  const linesAligned =
    purchase.resolvedLines.length > 0 && purchase.resolvedLines.length === (input.lines ?? []).length;
  const totalUnits = (input.lines ?? []).reduce((sum, l) => sum + l.quantity, 0);

  // ── C. Precio de venta por línea (contado o derivado de la cuota pactada) ──
  let salePrices: number[] | null = null;
  if (input.agreedInstallmentCOP !== undefined) {
    if (input.mode !== "credito") {
      blocked = true;
      checks.push({
        rule: "R-CRE-01",
        result: "fail",
        detail: "`agreedInstallmentCOP` solo aplica a mode 'credito'.",
      });
    } else if ((input.lines ?? []).length !== 1 || totalUnits !== 1) {
      blocked = true;
      checks.push({
        rule: "R-CRE-01",
        result: "fail",
        detail: "La cuota pactada solo se usa con una sola unidad; para varias envía `salePriceCOP` por línea.",
      });
    } else if (input.lines[0].salePriceCOP !== undefined) {
      blocked = true;
      checks.push({
        rule: "R-CRE-01",
        result: "fail",
        detail: "Envía el precio de contado (`salePriceCOP`) o la cuota pactada (`agreedInstallmentCOP`), no ambos.",
      });
    } else if (input.termMonths === undefined) {
      missing.push({
        field: "termMonths",
        question: "¿A cuántas cuotas se pactó el crédito? (requerido con `agreedInstallmentCOP`).",
      });
    } else if (initialDepositCOP !== null) {
      const pricing = priceFromAgreedInstallment({
        agreedInstallmentCOP: input.agreedInstallmentCOP,
        termMonths: input.termMonths,
        initialDepositCOP,
        monthlyRate: rate.monthlyRate,
      });
      checks.push(pricing.check);
      if (pricing.ok) salePrices = [pricing.priceCOP];
      else blocked = true;
    }
  } else {
    const prices: number[] = [];
    for (const [idx, line] of (input.lines ?? []).entries()) {
      if (line.salePriceCOP === undefined) {
        missing.push({
          field: `lines[${idx}].salePriceCOP`,
          question: `Línea #${idx + 1}: ¿a qué precio unitario de contado se le vende al cliente?${input.mode === "credito" ? " (o envía `agreedInstallmentCOP` + `termMonths` si se pactó por cuota)" : ""}`,
        });
      } else {
        prices.push(Math.round(line.salePriceCOP));
      }
    }
    if (prices.length === (input.lines ?? []).length) salePrices = prices;
  }

  // ── D. Nunca bajo costo aterrizado (R-VEN-01) ──
  let totalSaleCOP = 0;
  let grossMarginCOP = 0;
  if (salePrices && linesAligned) {
    for (const [idx, line] of purchase.resolvedLines.entries()) {
      const price = salePrices[idx];
      if (price < line.landedUnitCostCOP) {
        blocked = true;
        checks.push({
          rule: "R-VEN-01",
          result: "fail",
          detail: `"${line.productName}": precio de venta ${fmtCOP(price)} por debajo del costo aterrizado ${fmtCOP(line.landedUnitCostCOP)}.`,
        });
      } else {
        checks.push({
          rule: "R-VEN-01",
          result: "pass",
          detail: `"${line.productName}": precio ${fmtCOP(price)} ≥ costo aterrizado ${fmtCOP(line.landedUnitCostCOP)}.`,
        });
      }
      totalSaleCOP += price * line.quantity;
      grossMarginCOP += (price - line.landedUnitCostCOP) * line.quantity;
    }
  }

  // ── E. Cliente (obligatorio en crédito/apartado, R-CRE-06) ──
  const custRes = await resolveCustomerSpec({
    customerId: input.customerId,
    customerName: input.customerName,
    customerDocument: input.customerDocument,
    customerPhone: input.customerPhone,
    required: isLayaway,
  });
  checks.push(...custRes.checks);
  missing.push(...custRes.missing);
  if (custRes.blocked) blocked = true;
  if (custRes.customer?.isNew) createsNewEntity.push(`cliente "${custRes.customer.name}"`);

  // ── F. Lado del cliente: pagos de contado o plan de crédito/apartado ──
  let simulation: ReturnType<typeof simulateCredit> | null = null;
  let expiresAtDate: Date | null = null;

  if (input.mode === "contado") {
    const pendingPayments = missing.some((m) => m.field.startsWith("salePayments"));
    if (totalSaleCOP > 0 && !pendingPayments && salePayments.length > 0) {
      const paid = salePayments.reduce((s, p) => s + p.amountCOP, 0);
      if (Math.abs(paid - totalSaleCOP) > 0.01) {
        blocked = true;
        checks.push({
          rule: "R-VEN-03",
          result: "fail",
          detail: `Los pagos del cliente (${fmtCOP(paid)}) no igualan el total de la venta (${fmtCOP(totalSaleCOP)}).`,
        });
      } else {
        checks.push({
          rule: "R-VEN-03",
          result: "pass",
          detail: `Pagos del cliente cuadran con el total (${fmtCOP(totalSaleCOP)}).`,
        });
      }
    }
  } else if (initialDepositCOP !== null && totalSaleCOP > 0) {
    if (initialDepositCOP < 0 || initialDepositCOP >= totalSaleCOP) {
      blocked = true;
      checks.push({
        rule: "R-CRE-05",
        result: "fail",
        detail: `La cuota inicial (${fmtCOP(initialDepositCOP)}) debe ser ≥ 0 y menor al precio (${fmtCOP(totalSaleCOP)}).`,
      });
    } else {
      checks.push({
        rule: "R-CRE-05",
        result: "pass",
        detail: `Cuota inicial real: ${fmtCOP(initialDepositCOP)}.`,
      });
    }

    if (input.mode === "credito") {
      if (!rate.valid) {
        blocked = true;
        checks.push(rateInfo.check);
      } else if (input.termMonths === undefined) {
        missing.push({
          field: "termMonths",
          question: `¿A cuántos meses es el crédito? (R-CRE-04: entre 1 y ${policy.maxTermMonths}; sugerido ${policy.defaultTermMonths}).`,
        });
      } else if (!blocked) {
        try {
          simulation = simulateCredit({
            priceCOP: totalSaleCOP,
            downPaymentCOP: initialDepositCOP,
            termMonths: input.termMonths,
            monthlyRate: rate.monthlyRate,
            defaultTermMonths: policy.defaultTermMonths,
            maxTermMonths: policy.maxTermMonths,
            startDate: occurredAt ?? new Date(),
          });
          checks.push(rateInfo.check);
          checks.push({
            rule: "R-CRE-03",
            result: "pass",
            detail: `Sistema francés: ${simulation.termMonths} cuotas de ${fmtCOP(simulation.installmentCOP)}, intereses ${fmtCOP(simulation.totalInterestCOP)}.`,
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
          expiresAtDate = simulation.schedule[simulation.schedule.length - 1].dueDate;
        } catch (err) {
          blocked = true;
          checks.push({
            rule: "R-CRE-04",
            result: "fail",
            detail: err instanceof Error ? err.message : "Parámetros de crédito inválidos.",
          });
        }
      }
    } else {
      const base = occurredAt ?? new Date();
      expiresAtDate =
        (input.expiresAt ? parseBogotaIsoDate(input.expiresAt) : null) ??
        new Date(base.getTime() + policy.expiresInDays * 24 * 60 * 60 * 1000);
    }
  }

  if (blocked) {
    return {
      status: "blocked",
      draftId: null,
      kind: "purchase_and_sell",
      missing,
      resolved: { purchaseTotalCOP: purchase.totalCOP, totalSaleCOP },
      preview: null,
      checks,
      requiresUserConfirmation: false,
      reasons: [],
    };
  }

  const provider = purchase.resolvedProvider;
  const customer = custRes.customer;
  const isReady =
    missing.length === 0 &&
    Boolean(provider) &&
    Boolean(occurredAt) &&
    linesAligned &&
    Boolean(salePrices) &&
    Boolean(customer) &&
    (input.mode === "contado" || Boolean(expiresAtDate)) &&
    (input.mode !== "credito" || Boolean(simulation));

  const effDate = occurredAt ?? new Date();
  const occurredAtKey = bogotaDateKey(effDate);
  const occurredAtHuman = formatBogotaHumanDate(effDate);
  const purchasePayload = provider
    ? buildResolvedPurchasePayload(purchase, provider, effDate, input.purchaseNotes)
    : null;

  const escalation = await evaluateConfirmationWithPolicy({
    amountCOP: Math.max(purchase.totalCOP, totalSaleCOP),
    occurredAt: effDate,
    createsNewEntity,
    extraReasons:
      input.mode === "credito" && rateInfo.confirmationReason
        ? [rateInfo.confirmationReason]
        : [],
  });

  const depositPaymentMethod: PaymentMethod =
    input.depositPaymentMethod ??
    (depositAccount ? defaultMethodForAccountType(depositAccount.type) : "cash");

  const resolvedPayload: Record<string, unknown> = {
    mode: input.mode,
    occurredAtIso: effDate.toISOString(),
    occurredAtBogota: occurredAtKey,
    purchase: purchasePayload,
    salePrices: salePrices ?? [],
    totalSaleCOP,
    grossMarginCOP,
    customer,
    salePayments,
    initialDepositCOP: initialDepositCOP ?? 0,
    depositAccountId: depositAccount?.id ?? null,
    depositAccountName: depositAccount?.name ?? null,
    depositPaymentMethod,
    depositReferenceCode: input.depositReferenceCode?.trim() || null,
    monthlyRate: input.mode === "credito" ? rate.monthlyRate : null,
    rateSource: input.mode === "credito" ? rate.source : null,
    termMonths: simulation?.termMonths ?? null,
    installmentCOP: simulation?.installmentCOP ?? null,
    totalPayableCOP: simulation?.totalPayableCOP ?? null,
    expiresAtIso: expiresAtDate?.toISOString() ?? null,
    incomingByAccount: Object.fromEntries(incomingByAccount),
  };

  let preview: PrepareDraftResponse["preview"] = null;
  if (isReady && provider && customer && purchasePayload && salePrices) {
    const purchaseEffects = [
      `Factura de compra: ${purchasePayload.invoiceNumber ?? "asignación automática FIC-XXXXXXX"}`,
      ...purchase.resolvedLines.map(
        (l) =>
          `Compra: +${l.quantity} ${l.productName} (${l.condition}, costo aterrizado ${fmtCOP(l.landedUnitCostCOP)}${l.warrantyMonths !== null ? `, garantía ${l.warrantyMonths} mes(es)` : ""}${l.isSerialized ? (l.useProvisionalSerials ? ", serial provisional SN-FIC-XXXXXX" : `, serial ${l.serialNumbers.join(", ")}`) : ""})`,
      ),
      ...(purchase.extraCosts.length > 0
        ? [`Costos aterrizados: ${purchase.extraCosts.map((c) => `${c.concept} ${fmtCOP(c.amount)}`).join(" + ")}`]
        : []),
      ...(purchase.resolvedPayments.length > 0
        ? purchase.resolvedPayments.map(
            (p) => `Egreso al proveedor: -${fmtCOP(p.amountCOP)} desde ${p.accountName}`,
          )
        : ["Compra a crédito con el proveedor (sin egreso de caja)"]),
    ];

    const deliveryEffects =
      input.mode === "contado"
        ? [
            `Venta de contado a ${customer.name}: ${fmtCOP(totalSaleCOP)}`,
            ...salePayments.map((p) => `Ingreso del cliente: +${fmtCOP(p.amountCOP)} en ${p.accountName}`),
          ]
        : [
            input.mode === "credito"
              ? `Entrega al cliente: la(s) unidad(es) salen del stock disponible vinculadas al crédito (no quedan pendientes de recoger)`
              : `Apartado: la(s) unidad(es) quedan reservadas hasta liquidar (vence ${formatBogotaHumanDate(expiresAtDate!)})`,
            initialDepositCOP && initialDepositCOP > 0 && depositAccount
              ? `Abono inicial: +${fmtCOP(initialDepositCOP)} en ${depositAccount.name}`
              : "Sin abono inicial (sin movimiento de caja)",
            ...(simulation
              ? [
                  `Tasa mensual ${rate.source === "agreed" ? "pactada" : "sugerida por política"}: ${fmtRate(rate.monthlyRate)} (sistema francés)`,
                  `Cronograma: ${simulation.termMonths} cuotas de ${fmtCOP(simulation.installmentCOP)}${simulation.lastInstallmentCOP !== simulation.installmentCOP ? ` (última ${fmtCOP(simulation.lastInstallmentCOP)})` : ""}`,
                  `Intereses totales: ${fmtCOP(simulation.totalInterestCOP)} · Total a pagar: ${fmtCOP(simulation.totalPayableCOP)}`,
                ]
              : []),
          ];

    preview = {
      summary: `Comprar a ${provider.name} por ${fmtCOP(purchase.totalCOP)} y registrar ${MODE_LABEL[input.mode]} a ${customer.name} por ${fmtCOP(totalSaleCOP)}${simulation ? ` (${simulation.termMonths} cuotas de ${fmtCOP(simulation.installmentCOP)} al ${fmtRate(rate.monthlyRate)})` : ""} el ${occurredAtHuman} (${occurredAtKey}), en una sola operación.`,
      effects: [
        ...purchaseEffects,
        ...deliveryEffects,
        `Margen bruto (precio − costo aterrizado): ${fmtCOP(grossMarginCOP)}${input.mode === "credito" ? "; los intereses se reconocen aparte, cuota a cuota" : ""}`,
        "Atómico: si algo falla no se registra ni la compra ni la entrega.",
      ],
      occurredAtHuman,
    };
  }

  const expectedAccount =
    input.mode === "contado"
      ? (salePayments[0]?.accountName ?? null)
      : (depositAccount?.name ?? null);
  const expectedSummary =
    isReady && customer
      ? {
          amountCOP: totalSaleCOP,
          counterpartyName: customer.name,
          accountName: expectedAccount,
          occurredAt: occurredAtKey,
        }
      : null;

  const fingerprint = computeTargetFingerprint({
    kind: "purchase_and_sell",
    explicitSerials: [...purchase.allExplicitSerials].sort(),
    accounts: [
      ...purchase.resolvedPayments.map((p) => p.accountId),
      ...incomingByAccount.keys(),
    ].sort(),
  });

  const saved = await upsertAgentDraft({
    draftId: input.draftId,
    kind: "purchase_and_sell",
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
    kind: "purchase_and_sell",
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

// ── Commit executor ─────────────────────────────────────────────────

let registered = false;

export function registerPurchaseAndSellCommitExecutor(): void {
  if (registered) return;
  registered = true;

  registerDraftCommitExecutor("purchase_and_sell", {
    verifyBeforeCommit: async (tx, draft) => {
      const r = draft.resolvedPayload as unknown as ResolvedPurchaseAndSell;
      const incoming = new Map(Object.entries(r.incomingByAccount ?? {}));
      const purchaseCheck = await verifyResolvedPurchase(tx, r.purchase, incoming);
      if (!purchaseCheck.ok) return purchaseCheck;

      // R-CRE-02: tasa sobre el piso y, si salió de la política, aún vigente.
      if (r.mode === "credito") {
        const policy = await getCreditPolicies();
        if (!isDraftRateCurrent(r, policy.monthlyRate)) {
          return {
            ok: false,
            stale: true,
            reason: `La tasa de política cambió o la del borrador ya no es válida (borrador ${r.monthlyRate === null ? "sin tasa" : fmtRate(r.monthlyRate)}, política ${fmtRate(policy.monthlyRate)}).`,
          };
        }
      }
      return { ok: true };
    },
    execute: async (tx, draft, ctx): Promise<DraftCommitResult> => {
      const r = draft.resolvedPayload as unknown as ResolvedPurchaseAndSell;

      // 1. Compra: crea proveedor/producto si faltan, unidades y egresos.
      const bought = await executeResolvedPurchase(tx, r.purchase, ctx, draft.id);

      // 2. Cliente (FIC-XXXXXX si no entregó cédula).
      const customer = await ensureAgentCustomer(tx, r.customer, ctx);

      // 3. Las unidades recién creadas van al cliente.
      const items = bought.lines.flatMap<SaleItem>((line, idx) => {
        const price = r.salePrices[idx];
        if (line.isSerialized) {
          if (line.units.length !== line.quantity) {
            throw new Error(
              `"${line.productName}": se esperaban ${line.quantity} unidad(es) y la compra creó ${line.units.length}.`,
            );
          }
          return line.units.map((u) => ({
            productId: line.productId,
            productItemId: u.productItemId,
            price,
            quantity: 1,
            isSerialized: true,
          }));
        }
        return [
          {
            productId: line.productId,
            productItemId: null,
            price,
            quantity: line.quantity,
            isSerialized: false,
          },
        ];
      });

      let entityType: string;
      let entityId: string;
      let deliveryLines: string[];

      if (r.mode === "contado") {
        const sale = await processSale(
          {
            items,
            totalAmount: r.totalSaleCOP,
            userId: ctx.actor!.userId,
            customerId: customer.id,
            payments: r.salePayments.map((p) => ({
              accountId: p.accountId,
              method: p.method,
              amount: p.amountCOP,
              referenceCode: p.referenceCode,
              notes: p.notes,
            })),
          },
          { ...ctx, idempotencyKey: `${draft.id}:sale` },
        );
        entityType = "sale";
        entityId = sale.saleId;
        deliveryLines = [
          `Venta de contado a ${customer.name}: ${fmtCOP(r.totalSaleCOP)}`,
          `Pagos del cliente: ${r.salePayments.map((p) => `${p.accountName} ${fmtCOP(p.amountCOP)}`).join(" + ")}`,
        ];
      } else {
        const layaway = await createLayaway(
          {
            customerId: customer.id,
            type: r.mode,
            items,
            totalAmount: r.totalSaleCOP,
            initialDeposit: r.initialDepositCOP,
            termMonths: r.termMonths ?? undefined,
            interestRate: r.monthlyRate ?? undefined,
            expiresAt: new Date(r.expiresAtIso!),
            paymentMethod: r.depositPaymentMethod,
            accountId: r.depositAccountId ?? undefined,
            referenceCode: r.depositReferenceCode ?? undefined,
          },
          { ...ctx, idempotencyKey: `${draft.id}:layaway` },
        );
        entityType = r.mode;
        entityId = layaway.id;
        deliveryLines = [
          r.mode === "credito"
            ? `Crédito a ${customer.name}: ${fmtCOP(r.totalSaleCOP)} de contado, inicial ${fmtCOP(r.initialDepositCOP)}${r.depositAccountName ? ` en ${r.depositAccountName}` : ""}`
            : `Apartado sin interés a ${customer.name}: ${fmtCOP(r.totalSaleCOP)}, abono inicial ${fmtCOP(r.initialDepositCOP)}${r.depositAccountName ? ` en ${r.depositAccountName}` : ""}`,
          ...(r.mode === "credito" && r.termMonths && r.installmentCOP && r.monthlyRate !== null
            ? [
                `Plan: ${r.termMonths} cuotas de ${fmtCOP(r.installmentCOP)} al ${fmtRate(r.monthlyRate)} mensual${r.totalPayableCOP ? ` (total a pagar ${fmtCOP(r.totalPayableCOP)})` : ""}`,
                "Unidad entregada al cliente (fuera del stock disponible).",
              ]
            : [`Vence: ${formatBogotaHumanDate(new Date(r.expiresAtIso!))}`]),
        ];
      }

      const receipt = [
        ...formatPurchaseReceipt(r.purchase, bought),
        ...deliveryLines,
        `Margen bruto: ${fmtCOP(r.grossMarginCOP)}`,
      ].join("\n");

      return {
        entityType,
        entityId,
        receipt,
        auditAction: "mcp.purchase_and_sell.create",
        auditChanges: {
          mode: { old: null, new: r.mode },
          purchaseId: { old: null, new: bought.purchaseId },
          invoiceNumber: { old: null, new: bought.invoiceNumber },
          purchaseTotalCOP: { old: null, new: r.purchase.totalCOP },
          totalSaleCOP: { old: null, new: r.totalSaleCOP },
          customer: { old: null, new: customer.name },
        },
        revalidate: ["purchases", "inventory", "cash", r.mode === "contado" ? "sales" : "layaways"],
      };
    },
  });
}
