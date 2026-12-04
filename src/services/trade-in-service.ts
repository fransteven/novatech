import { ilike } from "drizzle-orm";
import { categories, providers } from "@/db/schema";
import { runInTx, resolveOccurredAt, type ServiceContext } from "./service-context";
import { PurchaseService } from "./purchase-service";
import { processSale } from "./pos-service";
import { createProduct, generateProductSku } from "./product-service";
import {
  validateUsedDeviceChecklist,
  type UsedDeviceChecklistInput,
} from "@/lib/business-rules/used-device-checklist";
import {
  getNextFictitiousInvoiceNumber,
  getNextFictitiousSerials,
} from "@/lib/fictitious-documents";
import type { SaleItem, SalePayment } from "@/lib/validators/pos-validator";

export interface TradeInDeviceInput {
  productId?: string | null;
  newProduct?: {
    name: string;
    categoryName: string;
    suggestedPriceCOP: number;
    warrantyMonths?: number;
  };
  serialNumber?: string | null;
  useProvisionalSerial?: boolean;
  valueCOP: number;
  warrantyMonths?: number;
  checklist: UsedDeviceChecklistInput;
  notes?: string;
}

export interface ExecuteTradeInSaleInput {
  items: SaleItem[];
  totalAmountCOP: number;
  customerId: string;
  customerName: string;
  userId: string;
  realPayments: SalePayment[];
  tradeIn: TradeInDeviceInput;
  /** Cuenta puente en la que compensa compra (-value) y abono de venta (+value). */
  settlementAccountId: string;
  idempotencyKey: string;
}

/**
 * Ejecuta una venta con parte de pago (trade-in) en UNA sola transacción atómica (R-VEN-06):
 * 1. Valida checklist de usado (R-COM-06).
 * 2. Busca o crea el proveedor espejo "<Cliente> (parte de pago)".
 * 3. Registra la compra del equipo usado con factura FIC-XXXXXXX y egreso compensatorio.
 * 4. Registra la venta con pagos = dinero real + valor acreditado por parte de pago.
 * Resultado neto en caja = solo el dinero real recibido.
 */
export async function executeTradeInSale(
  input: ExecuteTradeInSaleInput,
  ctx?: ServiceContext,
) {
  const checklistResult = validateUsedDeviceChecklist(input.tradeIn.checklist);
  if (!checklistResult.approved) {
    throw new Error(`Checklist de parte de pago rechazado (R-COM-06): ${checklistResult.summary}`);
  }

  const realSum = input.realPayments.reduce((s, p) => s + p.amount, 0);
  if (Math.abs(realSum + input.tradeIn.valueCOP - input.totalAmountCOP) > 0.01) {
    throw new Error(
      `Los pagos reales ($${realSum}) + parte de pago ($${input.tradeIn.valueCOP}) no igualan el total ($${input.totalAmountCOP}) (R-VEN-03).`,
    );
  }

  const occurredAt = resolveOccurredAt(undefined, ctx);

  return await runInTx(ctx, async (tx) => {
    const txCtx: ServiceContext = {
      ...ctx,
      tx,
      occurredAt,
    };

    // 1. Proveedor espejo "<Cliente> (parte de pago)"
    const mirrorProviderName = `${input.customerName} (parte de pago)`;
    let [mirrorProvider] = await tx
      .select()
      .from(providers)
      .where(ilike(providers.name, mirrorProviderName))
      .limit(1);

    if (!mirrorProvider) {
      [mirrorProvider] = await tx
        .insert(providers)
        .values({
          name: mirrorProviderName,
          notes: "Proveedor espejo generado automáticamente por parte de pago (R-VEN-06).",
        })
        .returning();
    }

    // 2. Resolver o crear producto del equipo recibido
    let tradeProductId = input.tradeIn.productId ?? null;
    if (!tradeProductId && input.tradeIn.newProduct) {
      let [cat] = await tx
        .select()
        .from(categories)
        .where(ilike(categories.name, input.tradeIn.newProduct.categoryName.trim()))
        .limit(1);
      if (!cat) {
        [cat] = await tx
          .insert(categories)
          .values({ name: input.tradeIn.newProduct.categoryName.trim() })
          .returning();
      }
      const sku = generateProductSku(cat.name, input.tradeIn.newProduct.name);
      const createdProd = await createProduct(
        {
          name: input.tradeIn.newProduct.name.trim(),
          categoryId: cat.id,
          price: input.tradeIn.newProduct.suggestedPriceCOP.toString(),
          isSerialized: true,
          warrantyMonths: input.tradeIn.newProduct.warrantyMonths ?? 3,
          sku,
        },
        tx,
      );
      tradeProductId = createdProd.id;
    }

    if (!tradeProductId) {
      throw new Error("Se requiere productId o newProduct para el equipo recibido en parte de pago.");
    }

    const serialNumber = input.tradeIn.serialNumber?.trim()
      ? input.tradeIn.serialNumber.trim()
      : (await getNextFictitiousSerials(1, tx))[0];

    // 3. Compra del usado (factura FIC-XXXXXXX)
    const invoiceNumber = await getNextFictitiousInvoiceNumber(tx);
    const tradePurchase = await PurchaseService.createPurchase(
      {
        idempotencyKey: `${input.idempotencyKey}:tradein_purchase`,
        providerId: mirrorProvider.id,
        purchaseDate: occurredAt,
        invoiceNumber,
        notes: `Recibido como parte de pago de ${input.customerName}.`,
        details: [
          {
            productId: tradeProductId,
            quantity: 1,
            unitCost: input.tradeIn.valueCOP,
            serialNumbers: [serialNumber],
            condition: "used",
            warrantyMonths: input.tradeIn.warrantyMonths ?? 3,
            conditionDetails: checklistResult.conditionDetails,
            notes: input.tradeIn.notes,
          },
        ],
        extraCosts: [],
        amountPaid: input.tradeIn.valueCOP,
        accountId: input.settlementAccountId,
        paymentMethod: "cash",
        referenceCode: "PARTE-DE-PAGO",
        userId: input.userId,
      },
      txCtx,
    );

    // 4. Venta con pagos = dinero real + compensación parte de pago
    const salePayments: SalePayment[] = [
      ...input.realPayments,
      {
        accountId: input.settlementAccountId,
        method: "cash",
        amount: input.tradeIn.valueCOP,
        referenceCode: "PARTE-DE-PAGO",
        notes: `Parte de pago: serial ${serialNumber} (compra ${invoiceNumber})`,
      },
    ];

    const saleRes = await processSale(
      {
        items: input.items,
        totalAmount: input.totalAmountCOP,
        userId: input.userId,
        customerId: input.customerId,
        payments: salePayments,
      },
      {
        ...txCtx,
        idempotencyKey: `${input.idempotencyKey}:sale`,
      },
    );

    return {
      saleId: saleRes.saleId,
      tradeInPurchaseId: tradePurchase.id,
      tradeInInvoiceNumber: invoiceNumber,
      tradeInSerial: serialNumber,
      netCashInCOP: Math.round(realSum),
    };
  });
}
