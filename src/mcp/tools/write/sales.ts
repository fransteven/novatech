import { z } from "zod";
import { customerDocumentField, customerNameField, customerPhoneField } from "./identity-fields";
import { registerMcpTool } from "@/mcp/registry";
import {
  prepareLayawayDraft,
  prepareSaleDraft,
  registerSalesCommitExecutors,
} from "@/services/agent-sales-service";

let registered = false;

export function registerSalesWriteTools(): void {
  if (registered) return;
  registered = true;

  registerSalesCommitExecutors();

  // 1. prepare_sale
  registerMcpTool({
    name: "prepare_sale",
    title: "Preparar borrador de venta (contado o parte de pago)",
    description:
      "Prepara un borrador de venta de contado con pagos divididos, cliente (asigna FIC-XXXXXX si falta cédula, R-VEN-04) y soporte atómico de parte de pago (trade-in, R-VEN-06; sin peritaje ni checklist). Bloquea ventas bajo costo (R-VEN-01) o unidades no disponibles (R-VEN-02).",
    category: "prepare",
    permission: "write",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      draftId: z.string().optional(),
      items: z
        .array(
          z.object({
            productId: z.string().optional().describe("UUID del producto"),
            productItemId: z.string().optional().describe("UUID de la unidad física serializada"),
            serialNumber: z.string().optional().describe("IMEI/serial de la unidad física"),
            quantity: z.number().int().positive().describe("Unidades (1 para serializados)"),
            unitPriceCOP: z.number().int().positive().describe("Precio unitario de venta en COP"),
          }),
        )
        .min(1),
      customerId: z.string().optional(),
      customerName: customerNameField,
      customerDocument: customerDocumentField,
      customerPhone: customerPhoneField,
      payments: z
        .array(
          z.object({
            accountId: z.string().optional(),
            accountHint: z.string().optional().describe("Nombre o alias de la cuenta destino"),
            amountCOP: z.number().int().positive(),
            method: z.enum(["cash", "transfer", "card", "wallet"]).optional(),
            referenceCode: z.string().optional(),
            notes: z.string().optional(),
          }),
        )
        .describe("Pagos en dinero real recibidos (junto con tradeIn.valueCOP deben igualar el total)"),
      tradeIn: z
        .object({
          productId: z.string().optional(),
          newProduct: z
            .object({
              name: z.string(),
              categoryName: z.string(),
              suggestedPriceCOP: z.number().int().positive(),
              warrantyMonths: z.number().int().min(0).max(36).optional(),
            })
            .optional(),
          serialNumber: z.string().optional().describe("IMEI/serial real del equipo recibido; si no se tiene usa useProvisionalSerial"),
          useProvisionalSerial: z
            .boolean()
            .optional()
            .describe("True si no se tiene el IMEI/serial del equipo recibido: el servidor asigna SN-FIC-XXXXXX (nunca escribas un SN-FIC- tú mismo)"),
          valueCOP: z.number().int().positive().describe("Valor acreditado por el equipo recibido"),
          warrantyMonths: z.number().int().min(0).max(36).optional(),
          batteryHealth: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe("Opcional: % de salud de batería del equipo recibido"),
          notes: z.string().optional(),
        })
        .optional()
        .describe("Equipo usado recibido como parte de pago (R-VEN-06)"),
      occurredAt: z.string().optional().describe("Fecha real de la venta YYYY-MM-DD (Bogotá)"),
    }),
    handler: async (args, { actor }) => {
      const res = await prepareSaleDraft(
        {
          draftId: args.draftId,
          items: args.items,
          customerId: args.customerId,
          customerName: args.customerName,
          customerDocument: args.customerDocument,
          customerPhone: args.customerPhone,
          payments: args.payments,
          tradeIn: args.tradeIn,
          occurredAt: args.occurredAt,
        },
        actor,
      );

      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.preview?.summary ?? `Borrador sale: ${res.status}`,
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

  // 2. prepare_layaway (crédito o apartado sin interés)
  registerMcpTool({
    name: "prepare_layaway",
    title: "Preparar borrador de crédito o apartado sin interés",
    description:
      "Prepara un crédito (sistema francés, tasa sugerida por política o la que pacte el socio, siempre mayor al 3%, mismo precio de contado, R-CRE-01 a R-CRE-06) o un apartado sin interés. En un crédito el equipo se entrega al crearlo: la unidad sale del stock disponible vinculada al crédito. La vista previa muestra tasa, cuota y total a pagar. Usa `simulate_credit` previamente para mostrar opciones al socio.",
    category: "prepare",
    permission: "write",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      draftId: z.string().optional(),
      type: z
        .enum(["credito", "sin_interes"])
        .describe("'credito' = financiado con amortización francesa; 'sin_interes' = apartado simple"),
      items: z
        .array(
          z.object({
            productId: z.string().optional(),
            productItemId: z
              .string()
              .optional()
              .describe("UUID de la unidad física (lo devuelve el recibo de compra o search_inventory)"),
            serialNumber: z.string().optional().describe("Serial/IMEI exacto (incluye SN-FIC- provisionales)"),
            quantity: z.number().int().positive(),
            unitPriceCOP: z
              .number()
              .int()
              .positive()
              .optional()
              .describe("Precio de contado en COP (omitir solo si se envía agreedInstallmentCOP)"),
          }),
        )
        .min(1),
      customerId: z.string().optional(),
      customerName: customerNameField,
      customerDocument: customerDocumentField,
      customerPhone: customerPhoneField,
      initialDepositCOP: z
        .number()
        .int()
        .min(0)
        .describe("Cuota inicial realmente pagada en COP. Pregúntala al socio: usa 0 solo si confirmó que no hubo anticipo"),
      termMonths: z
        .number()
        .int()
        .min(1)
        .max(60)
        .optional()
        .describe("Plazo en meses (solo para type='credito')"),
      targetInstallmentCOP: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cuota objetivo para calcular plazo automáticamente (R-CRE-04)"),
      agreedInstallmentCOP: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cuota fija pactada (crédito de una unidad, con termMonths): el precio de venta = inicial + valor presente de las cuotas"),
      requestedMonthlyRate: z
        .number()
        .optional()
        .describe("Tasa mensual pactada como fracción (0.06 = 6%), siempre mayor a 0.03. Envíala solo si el socio la indicó; omitida = tasa sugerida por política (R-CRE-02)"),
      accountId: z.string().optional(),
      accountHint: z.string().optional().describe("Cuenta destino de la cuota inicial (obligatoria si initialDepositCOP > 0)"),
      paymentMethod: z.enum(["cash", "transfer", "card", "wallet"]).optional(),
      referenceCode: z.string().optional(),
      occurredAt: z.string().optional().describe("Fecha real de inicio YYYY-MM-DD (Bogotá)"),
      expiresAt: z.string().optional().describe("Fecha de vencimiento referencial YYYY-MM-DD"),
    }),
    handler: async (args, { actor }) => {
      const res = await prepareLayawayDraft(args, actor);
      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.preview?.summary ?? `Borrador layaway (${args.type}): ${res.status}`,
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
