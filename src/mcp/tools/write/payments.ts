import { z } from "zod";
import { registerMcpTool } from "@/mcp/registry";
import {
  prepareIncomingPaymentDraft,
  prepareOutgoingPaymentDraft,
  registerPaymentCommitExecutors,
} from "@/services/agent-payment-service";

let registered = false;

export function registerPaymentWriteTools(): void {
  if (registered) return;
  registered = true;

  registerPaymentCommitExecutors();

  registerMcpTool({
    name: "prepare_incoming_payment",
    title: "Preparar borrador de pago entrante de cliente",
    description:
      "Prepara un borrador validado de pago recibido de un cliente hacia un crédito, apartado o préstamo. Acepta `candidateId` de `match_payment`. No modifica la base de datos hasta llamar `commit_draft`.",
    category: "prepare",
    permission: "write",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      draftId: z.string().optional().describe("UUID de borrador previo para enmendarlo"),
      candidateId: z
        .string()
        .optional()
        .describe("candidateId retornado por match_payment (ej. 'credito:<uuid>')"),
      targetType: z
        .enum(["credito", "apartado", "prestamo"])
        .optional()
        .describe("Tipo de obligación (si no se envía candidateId)"),
      targetId: z.string().optional().describe("UUID de la obligación (si no se envía candidateId)"),
      amountCOP: z
        .number()
        .int()
        .positive()
        .describe("Monto del pago en pesos colombianos enteros (COP)"),
      paymentType: z
        .enum(["cuota", "abono_cuota", "solo_interes", "abono_capital", "abono_sin_interes"])
        .optional()
        .describe("Tipo de pago a aplicar (R-PAG-01)"),
      scheduleNumber: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Número de cuota del cronograma"),
      capitalStrategy: z
        .enum(["reduce_term", "reduce_installment"])
        .optional()
        .describe("Obligatorio solo para abono_capital"),
      accountId: z.string().optional().describe("UUID exacto de la cuenta destino"),
      accountHint: z
        .string()
        .optional()
        .describe("Nombre o alias de la cuenta destino (ej. 'Nequi Juan Diego')"),
      paymentMethod: z
        .enum(["cash", "transfer", "card", "wallet"])
        .optional()
        .describe("Método de pago"),
      occurredAt: z
        .string()
        .optional()
        .describe("Fecha real del pago en formato YYYY-MM-DD (zona Bogotá)"),
      referenceCode: z.string().optional().describe("Referencia bancaria del comprobante"),
      notes: z.string().optional().describe("Notas adicionales"),
      payerName: z.string().optional().describe("Nombre del pagador tal como aparece en el comprobante"),
      matchConfidence: z
        .number()
        .int()
        .min(0)
        .max(100)
        .optional()
        .describe("Confianza (0..100) reportada por match_payment"),
    }),
    handler: async (args, { actor }) => {
      const res = await prepareIncomingPaymentDraft(args, actor);
      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.preview?.summary ?? `Borrador incoming_payment: ${res.status}`,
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

  registerMcpTool({
    name: "prepare_outgoing_payment",
    title: "Preparar borrador de pago saliente (proveedor o acreedor)",
    description:
      "Prepara un borrador validado de pago saliente hacia una compra a crédito pendiente o un acreedor. Valida saldo suficiente (R-CAJ-02). No modifica la base de datos hasta llamar `commit_draft`.",
    category: "prepare",
    permission: "write",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: z.object({
      draftId: z.string().optional().describe("UUID de borrador previo para enmendarlo"),
      candidateId: z
        .string()
        .optional()
        .describe("candidateId de match_payment ('purchase:<uuid>' o 'creditor:<uuid>')"),
      targetType: z
        .enum(["purchase", "creditor"])
        .optional()
        .describe("Tipo de destino del pago saliente"),
      targetId: z.string().optional().describe("UUID de la compra o del acreedor"),
      amountCOP: z.number().int().positive().describe("Monto en COP enteros"),
      accountId: z.string().optional().describe("UUID de la cuenta origen"),
      accountHint: z.string().optional().describe("Nombre o alias de la cuenta origen"),
      paymentMethod: z
        .enum(["cash", "transfer", "card", "wallet"])
        .optional()
        .describe("Método de pago"),
      occurredAt: z
        .string()
        .optional()
        .describe("Fecha real del pago en formato YYYY-MM-DD (zona Bogotá)"),
      referenceCode: z.string().optional().describe("Referencia bancaria"),
      notes: z.string().optional().describe("Notas adicionales"),
    }),
    handler: async (args, { actor }) => {
      const res = await prepareOutgoingPaymentDraft(args, actor);
      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.preview?.summary ?? `Borrador outgoing_payment: ${res.status}`,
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
