import { z } from "zod";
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
      "Prepara un borrador de venta de contado con pagos divididos, cliente (asigna FIC-XXXXXX si falta cédula, R-VEN-04) y soporte atómico de parte de pago (trade-in, R-VEN-06 + R-COM-06). Bloquea ventas bajo costo (R-VEN-01) o unidades no disponibles (R-VEN-02).",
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
      customerName: z.string().optional(),
      customerDocument: z
        .string()
        .optional()
        .describe("Cédula real; omitir si el cliente no la entrega para asignar FIC-XXXXXX"),
      customerPhone: z.string().optional(),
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
          serialNumber: z.string().optional(),
          useProvisionalSerial: z.boolean().optional(),
          valueCOP: z.number().int().positive().describe("Valor acreditado por el equipo recibido"),
          warrantyMonths: z.number().int().min(0).max(36).optional(),
          checklist: z.object({
            modelCheck: z.boolean(),
            invoiceCheck: z.boolean(),
            imeiMatch: z.boolean(),
            srtmCheck: z.boolean(),
            icloudLock: z.boolean(),
            screenCheck: z.boolean(),
            faceidCheck: z.boolean(),
            basebandCheck: z.boolean(),
            lciCheck: z.boolean(),
            batteryHealth: z.number().int().min(1).max(100),
            cameraCheck: z.boolean().optional(),
            micCheck: z.boolean().optional(),
            speakersCheck: z.boolean().optional(),
            notes: z.string().optional(),
          }),
          notes: z.string().optional(),
        })
        .optional()
        .describe("Equipo usado recibido como parte de pago (R-VEN-06 + R-COM-06)"),
      occurredAt: z.string().optional().describe("Fecha real de la venta YYYY-MM-DD (Bogotá)"),
    }),
    handler: async (args, { actor }) => {
      const normalizedTradeIn = args.tradeIn
        ? {
            productId: args.tradeIn.productId,
            newProduct: args.tradeIn.newProduct,
            serialNumber: args.tradeIn.serialNumber,
            useProvisionalSerial: args.tradeIn.useProvisionalSerial,
            valueCOP: args.tradeIn.valueCOP,
            warrantyMonths: args.tradeIn.warrantyMonths,
            notes: args.tradeIn.notes,
            checklist: {
              items: {
                "model-check": args.tradeIn.checklist.modelCheck,
                "invoice-check": args.tradeIn.checklist.invoiceCheck,
                "imei-match": args.tradeIn.checklist.imeiMatch,
                "srtm-check": args.tradeIn.checklist.srtmCheck,
                "icloud-lock": args.tradeIn.checklist.icloudLock,
                "screen-check": args.tradeIn.checklist.screenCheck,
                "faceid-check": args.tradeIn.checklist.faceidCheck,
                "baseband-check": args.tradeIn.checklist.basebandCheck,
                "lci-check": args.tradeIn.checklist.lciCheck,
                ...(args.tradeIn.checklist.cameraCheck !== undefined
                  ? { "camera-check": args.tradeIn.checklist.cameraCheck }
                  : {}),
                ...(args.tradeIn.checklist.micCheck !== undefined
                  ? { "mic-check": args.tradeIn.checklist.micCheck }
                  : {}),
                ...(args.tradeIn.checklist.speakersCheck !== undefined
                  ? { "speakers-check": args.tradeIn.checklist.speakersCheck }
                  : {}),
              },
              batteryHealth: args.tradeIn.checklist.batteryHealth,
              notes: args.tradeIn.checklist.notes,
            },
          }
        : undefined;

      const res = await prepareSaleDraft(
        {
          draftId: args.draftId,
          items: args.items,
          customerId: args.customerId,
          customerName: args.customerName,
          customerDocument: args.customerDocument,
          customerPhone: args.customerPhone,
          payments: args.payments,
          tradeIn: normalizedTradeIn,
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
      "Prepara un crédito (sistema francés, tasa mensual fija de política, mismo precio de contado, R-CRE-01 a R-CRE-06) o un apartado sin interés. Usa `simulate_credit` previamente para mostrar opciones al socio.",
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
            productItemId: z.string().optional(),
            serialNumber: z.string().optional(),
            quantity: z.number().int().positive(),
            unitPriceCOP: z.number().int().positive().describe("Precio de contado en COP"),
          }),
        )
        .min(1),
      customerId: z.string().optional(),
      customerName: z.string().optional(),
      customerDocument: z
        .string()
        .optional()
        .describe("Cédula real; omitir para asignar FIC-XXXXXX (R-CRE-06)"),
      customerPhone: z.string().optional(),
      initialDepositCOP: z.number().int().min(0).describe("Cuota inicial en COP (0 si no hay)"),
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
      requestedMonthlyRate: z
        .number()
        .optional()
        .describe("No enviar salvo para validar que se rechaza cualquier tasa distinta a la política (R-CRE-02)"),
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
