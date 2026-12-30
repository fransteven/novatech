import { z } from "zod";
import { customerDocumentField, customerNameField, customerPhoneField, providerPhoneField } from "./identity-fields";
import { registerMcpTool } from "@/mcp/registry";
import {
  preparePurchaseAndSellDraft,
  registerPurchaseAndSellCommitExecutor,
} from "@/services/agent-purchase-sale-service";
import {
  purchaseExtraCostSchema,
  purchaseLineSchema,
  purchasePaymentSchema,
} from "./operations";

let registered = false;

/**
 * prepare_purchase_and_sell: el flujo repetitivo "compro un equipo para un
 * cliente y se lo entrego" (contado, crédito o apartado) en un solo borrador
 * y una sola transacción.
 */
export function registerPurchaseAndSellTool(): void {
  if (registered) return;
  registered = true;

  registerPurchaseAndSellCommitExecutor();

  registerMcpTool({
    name: "prepare_purchase_and_sell",
    title: "Preparar compra a proveedor + venta/crédito/apartado al cliente (una sola operación)",
    description:
      "Úsalo cuando se compra un equipo o accesorio (nuevo o usado, de cualquier tipo) para entregárselo a un cliente: registra la compra (mismas reglas que prepare_purchase) y en la MISMA transacción la venta de contado (mode 'contado'), el crédito (mode 'credito', tasa sugerida por política o la pactada en `requestedMonthlyRate`, sistema francés; la unidad queda entregada) o el apartado sin interés (mode 'sin_interes'). Si algo falla no queda nada registrado. Precio por línea en `salePriceCOP`, o en crédito de una unidad la cuota pactada (`agreedInstallmentCOP` + `termMonths`). El abono del cliente puede pagar al proveedor desde la misma cuenta. `expected` del commit = precio total al cliente, nombre del cliente, cuenta donde entró su dinero (null si no pagó nada) y fecha.",
    category: "prepare",
    permission: "write",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      draftId: z.string().optional().describe("UUID de borrador previo para enmendarlo"),
      mode: z
        .enum(["contado", "credito", "sin_interes"])
        .describe("'contado' = venta pagada; 'credito' = financiado (equipo entregado); 'sin_interes' = apartado"),
      date: z
        .string()
        .optional()
        .describe("Fecha real de la compra y la entrega YYYY-MM-DD (Bogotá; no futura)"),
      providerId: z.string().optional().describe("UUID de proveedor existente"),
      providerName: z
        .string()
        .optional()
        .describe("Nombre del proveedor (o de la persona que vende el usado); se crea si no existe"),
      providerPhone: providerPhoneField,
      invoiceNumber: z
        .string()
        .optional()
        .describe("Factura legal del proveedor; omitir para asignar FIC-XXXXXXX (R-COM-02)"),
      purchaseNotes: z.string().optional(),
      lines: z
        .array(
          purchaseLineSchema.extend({
            salePriceCOP: z
              .number()
              .int()
              .positive()
              .optional()
              .describe("Precio unitario de contado al cliente (omitir solo si se usa agreedInstallmentCOP)"),
          }),
        )
        .min(1)
        .describe("Mercancía comprada; TODAS las unidades se entregan/reservan al cliente"),
      extraCosts: z
        .array(purchaseExtraCostSchema)
        .optional()
        .describe("Costos de la compra prorrateados al costo aterrizado (flete, GMF 4x1000...)"),
      purchasePayments: z
        .array(purchasePaymentSchema)
        .optional()
        .describe("Pagos al proveedor (vacío = compra a crédito con el proveedor)"),
      gmfConfirmed: z
        .boolean()
        .optional()
        .describe("True si el pago bancario al proveedor está exento de GMF o ya se agregó en extraCosts"),
      customerId: z.string().optional(),
      customerName: customerNameField,
      customerDocument: customerDocumentField,
      customerPhone: customerPhoneField,
      salePayments: z
        .array(
          z.object({
            accountId: z.string().optional(),
            accountHint: z.string().optional().describe("Cuenta donde entró el dinero del cliente"),
            amountCOP: z.number().int().positive(),
            method: z.enum(["cash", "transfer", "card", "wallet"]).optional(),
            referenceCode: z.string().optional(),
            notes: z.string().optional(),
          }),
        )
        .optional()
        .describe("Solo mode 'contado': pagos del cliente (deben sumar el total)"),
      initialDepositCOP: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Solo crédito/apartado: abono inicial REAL del cliente. Pregúntalo; 0 solo si confirmó que no hubo anticipo"),
      depositAccountId: z.string().optional(),
      depositAccountHint: z
        .string()
        .optional()
        .describe("Cuenta donde entró el abono inicial (obligatoria si initialDepositCOP > 0)"),
      depositPaymentMethod: z.enum(["cash", "transfer", "card", "wallet"]).optional(),
      depositReferenceCode: z.string().optional(),
      termMonths: z
        .number()
        .int()
        .min(1)
        .max(60)
        .optional()
        .describe("Solo crédito: plazo en meses"),
      agreedInstallmentCOP: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Solo crédito de una unidad: cuota fija pactada; el precio se deriva (inicial + valor presente)"),
      requestedMonthlyRate: z
        .number()
        .optional()
        .describe("Tasa mensual pactada como fracción (0.06 = 6%), siempre mayor a 0.03. Envíala solo si el socio la indicó; omitida = tasa sugerida por política (R-CRE-02)"),
      expiresAt: z
        .string()
        .optional()
        .describe("Solo apartado: vencimiento YYYY-MM-DD (default: política credit.expiresInDays)"),
    }),
    handler: async (args, { actor }) => {
      const res = await preparePurchaseAndSellDraft(args, actor);
      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.preview?.summary ?? `Borrador purchase_and_sell (${args.mode}): ${res.status}`,
        activityStatus:
          res.status === "blocked"
            ? "blocked"
            : res.status === "needs_info"
              ? "needs_info"
              : "ok",
        draftId: res.draftId,
      };
    },
  });
}
