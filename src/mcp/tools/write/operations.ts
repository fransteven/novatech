import { z } from "zod";
import { registerMcpTool } from "@/mcp/registry";
import {
  prepareCashTransferDraft,
  prepareExpenseDraft,
  preparePurchaseDraft,
  registerOperationCommitExecutors,
} from "@/services/agent-operations-service";

let registered = false;

export function registerOperationWriteTools(): void {
  if (registered) return;
  registered = true;

  registerOperationCommitExecutors();

  // 1. prepare_purchase (único ingreso de inventario, R-INV-01)
  registerMcpTool({
    name: "prepare_purchase",
    title: "Preparar borrador de compra (ingreso de inventario)",
    description:
      "ÚNICO camino de ingreso de inventario para agentes (R-INV-01). Soporta crear producto/proveedor nuevos, seriales o SN-FIC-, factura FIC-XXXXXXX automática, costos extra/GMF 4x1000, pagos desde varias cuentas o a crédito, y exige checklist completo para equipos usados (R-COM-06).",
    category: "prepare",
    permission: "write",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      draftId: z.string().optional().describe("UUID de borrador previo para enmendarlo"),
      providerId: z.string().optional().describe("UUID de proveedor existente"),
      providerName: z
        .string()
        .optional()
        .describe("Nombre del proveedor (o de la persona que vende el equipo usado); se crea si no existe"),
      providerPhone: z.string().optional().describe("Teléfono del proveedor (si es nuevo)"),
      purchaseDate: z
        .string()
        .optional()
        .describe("Fecha real de compra YYYY-MM-DD (no puede ser futura, R-COM-03)"),
      invoiceNumber: z
        .string()
        .optional()
        .describe("Número de factura legal; omitir si no existe para asignar FIC-XXXXXXX (R-COM-02)"),
      notes: z.string().optional().describe("Notas de la compra"),
      lines: z
        .array(
          z.object({
            productId: z.string().optional().describe("UUID de producto existente"),
            newProduct: z
              .object({
                name: z.string().describe("Nombre del nuevo producto"),
                categoryName: z.string().describe("Nombre de la categoría"),
                isSerialized: z.boolean().describe("True para teléfonos/relojes/consolas; false para accesorios"),
                suggestedPriceCOP: z.number().int().positive().describe("Precio de venta sugerido en COP"),
                warrantyMonths: z.number().int().min(0).max(36).optional(),
              })
              .optional()
              .describe("Crear producto nuevo si no existe en catálogo (R-INV-05)"),
            quantity: z.number().int().positive().describe("Cantidad de unidades"),
            unitCostCOP: z.number().int().positive().describe("Costo unitario base en COP enteros"),
            condition: z
              .enum(["new", "used", "refurbished"])
              .optional()
              .describe("Condición de la unidad física (R-INV-04; default 'new')"),
            warrantyMonths: z
              .number()
              .int()
              .min(0)
              .max(36)
              .optional()
              .describe("Garantía en meses para la unidad (presets 1, 3, 6)"),
            serialNumbers: z
              .array(z.string())
              .optional()
              .describe("Seriales/IMEI (1 por unidad si es serializado; omitir en no serializados)"),
            useProvisionalSerials: z
              .boolean()
              .optional()
              .describe("True si el equipo viene en tránsito sin IMEI aún (asigna SN-FIC-XXXXXX)"),
            barcodes: z
              .array(z.string())
              .optional()
              .describe("UPC/EAN de caja para accesorios no serializados"),
            usedChecklist: z
              .object({
                modelCheck: z.boolean().describe("model-check: iPhone 13 en adelante / modelo admitido"),
                invoiceCheck: z.boolean().describe("invoice-check: factura de contado / sin cuotas pendientes"),
                imeiMatch: z.boolean().describe("imei-match: cruce IMEI factura vs pantalla (*#06#)"),
                srtmCheck: z.boolean().describe("srtm-check: verificación SRTM / lista negra LIMPIO"),
                icloudLock: z.boolean().describe("icloud-lock: sin cuenta iCloud / restablecido en pantalla Hola"),
                screenCheck: z.boolean().describe("screen-check: pantalla y True Tone OK"),
                faceidCheck: z.boolean().describe("faceid-check: Face ID / biometría OK"),
                basebandCheck: z.boolean().describe("baseband-check: señal / llamada real sin Wi-Fi OK"),
                lciCheck: z.boolean().describe("lci-check: detector de humedad (LCI) blanco/plata OK"),
                batteryHealth: z.number().int().min(1).max(100).describe("Porcentaje exacto de salud de batería (1..100)"),
                cameraCheck: z.boolean().optional(),
                micCheck: z.boolean().optional(),
                speakersCheck: z.boolean().optional(),
                notes: z.string().optional(),
              })
              .optional()
              .describe("OBLIGATORIO cuando condition = 'used' (R-COM-06)"),
            notes: z.string().optional(),
          }),
        )
        .min(1)
        .describe("Líneas de mercancía a comprar"),
      extraCosts: z
        .array(
          z.object({
            concept: z.string().describe("Concepto (ej. Flete, Casillero, Arancel, GMF 4x1000)"),
            amountCOP: z.number().int().positive().describe("Monto en COP enteros"),
            notes: z.string().optional(),
          }),
        )
        .optional()
        .describe("Costos adicionales prorrateados al costo aterrizado (R-COM-04)"),
      payments: z
        .array(
          z.object({
            accountId: z.string().optional(),
            accountHint: z.string().optional().describe("Nombre o alias de la cuenta origen"),
            amountCOP: z.number().int().positive().describe("Monto pagado desde esta cuenta en COP"),
            paymentMethod: z.enum(["cash", "transfer", "card", "wallet"]).optional(),
            referenceCode: z.string().optional(),
          }),
        )
        .optional()
        .describe("Pagos realizados (vacío = compra 100% a crédito, R-COM-05)"),
      gmfConfirmed: z
        .boolean()
        .optional()
        .describe("True para confirmar que el pago bancario está exento de GMF o que ya fue considerado"),
    }),
    handler: async (args, { actor }) => {
      const normalizedLines = args.lines.map((line) => ({
        ...line,
        usedChecklist: line.usedChecklist
          ? {
              items: {
                "model-check": line.usedChecklist.modelCheck,
                "invoice-check": line.usedChecklist.invoiceCheck,
                "imei-match": line.usedChecklist.imeiMatch,
                "srtm-check": line.usedChecklist.srtmCheck,
                "icloud-lock": line.usedChecklist.icloudLock,
                "screen-check": line.usedChecklist.screenCheck,
                "faceid-check": line.usedChecklist.faceidCheck,
                "baseband-check": line.usedChecklist.basebandCheck,
                "lci-check": line.usedChecklist.lciCheck,
                ...(line.usedChecklist.cameraCheck !== undefined
                  ? { "camera-check": line.usedChecklist.cameraCheck }
                  : {}),
                ...(line.usedChecklist.micCheck !== undefined
                  ? { "mic-check": line.usedChecklist.micCheck }
                  : {}),
                ...(line.usedChecklist.speakersCheck !== undefined
                  ? { "speakers-check": line.usedChecklist.speakersCheck }
                  : {}),
              },
              batteryHealth: line.usedChecklist.batteryHealth,
              notes: line.usedChecklist.notes,
            }
          : undefined,
      }));

      const res = await preparePurchaseDraft(
        { ...args, lines: normalizedLines },
        actor,
      );
      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.preview?.summary ?? `Borrador purchase: ${res.status}`,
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

  // 2. prepare_expense
  registerMcpTool({
    name: "prepare_expense",
    title: "Preparar borrador de gasto operativo",
    description:
      "Prepara un borrador de gasto con categoría (creada si falta), cuenta origen y fecha real sincronizada con caja (R-GAS-01). Advierte si parece un regalo incluido en costo (R-GAS-02).",
    category: "prepare",
    permission: "write",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      draftId: z.string().optional(),
      amountCOP: z.number().int().positive().describe("Monto del gasto en COP enteros"),
      description: z.string().min(2).describe("Descripción clara del gasto"),
      categoryId: z.string().optional().describe("UUID de categoría de gasto"),
      categoryName: z.string().optional().describe("Nombre de categoría (se crea si no existe)"),
      accountId: z.string().optional(),
      accountHint: z.string().optional().describe("Nombre o alias de la cuenta origen"),
      paymentMethod: z.enum(["cash", "transfer", "card", "wallet"]).optional(),
      occurredAt: z.string().optional().describe("Fecha real YYYY-MM-DD (Bogotá)"),
      referenceCode: z.string().optional(),
    }),
    handler: async (args, { actor }) => {
      const res = await prepareExpenseDraft(args, actor);
      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.preview?.summary ?? `Borrador expense: ${res.status}`,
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

  // 3. prepare_cash_transfer
  registerMcpTool({
    name: "prepare_cash_transfer",
    title: "Preparar borrador de traslado entre cuentas",
    description:
      "Prepara un borrador de traslado interno de dinero entre dos cuentas de caja (R-CAJ-01, R-CAJ-02).",
    category: "prepare",
    permission: "write",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      draftId: z.string().optional(),
      fromAccountId: z.string().optional(),
      fromAccountHint: z.string().optional().describe("Nombre o alias de la cuenta origen"),
      toAccountId: z.string().optional(),
      toAccountHint: z.string().optional().describe("Nombre o alias de la cuenta destino"),
      amountCOP: z.number().int().positive().describe("Monto a trasladar en COP enteros"),
      occurredAt: z.string().optional().describe("Fecha real YYYY-MM-DD (Bogotá)"),
      notes: z.string().optional(),
    }),
    handler: async (args, { actor }) => {
      const res = await prepareCashTransferDraft(args, actor);
      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.preview?.summary ?? `Borrador cash_transfer: ${res.status}`,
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
