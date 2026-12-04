import { z } from "zod";
import { registerMcpTool } from "@/mcp/registry";
import {
  cancelAgentDraft,
  commitAgentDraft,
} from "@/services/agent-draft-service";

let registered = false;

export function registerDraftLifecycleTools(): void {
  if (registered) return;
  registered = true;

  registerMcpTool({
    name: "commit_draft",
    title: "Confirmar y ejecutar un borrador preparado",
    description:
      "Ejecuta transaccionalmente un borrador `ready` tras verificar: (1) coincidencia exacta de `expected` (que DEBES llenar releyendo la evidencia original, no copiando el preview), (2) confirmación explícita del socio si `requiresUserConfirmation` es true, (3) fingerprint vigente y reglas [B] del servidor.",
    category: "draft",
    permission: "write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.object({
      draftId: z.string().describe("UUID del borrador devuelto por prepare_*"),
      expected: z
        .object({
          amountCOP: z
            .number()
            .int()
            .min(0)
            .describe("Monto total en COP enteros verificado desde la evidencia original"),
          counterpartyName: z
            .string()
            .describe("Nombre del cliente, proveedor, acreedor o concepto verificado desde la evidencia original"),
          accountName: z
            .string()
            .optional()
            .describe("Nombre de la cuenta bancaria/caja verificada (omitir solo si no mueve caja, ej. compra 100% a crédito)"),
          occurredAt: z
            .string()
            .describe("Fecha real YYYY-MM-DD (Bogotá) verificada desde la evidencia original"),
        })
        .describe("Doble verificación del modelo: rellenar releyendo la evidencia original"),
      userConfirmed: z
        .boolean()
        .optional()
        .describe("True solo cuando el socio confirmó explícitamente una operación marcada con requiresUserConfirmation"),
    }),
    handler: async (args, { actor }) => {
      const outcome = await commitAgentDraft({
        draftId: args.draftId,
        expected: args.expected,
        userConfirmed: args.userConfirmed,
        actor,
      });

      if (outcome.status === "committed" || outcome.status === "already_committed") {
        return {
          data: outcome as unknown as Record<string, unknown>,
          summary: outcome.receipt,
          activityStatus: "ok",
          draftId: outcome.draftId,
          entityType: outcome.entityType,
          entityId: outcome.entityId,
        };
      }

      const isNeedsInfo = outcome.status === "confirmation_required";
      const summary = "message" in outcome ? outcome.message : outcome.receipt;
      return {
        data: outcome as unknown as Record<string, unknown>,
        summary,
        activityStatus: isNeedsInfo ? "needs_info" : "blocked",
        draftId: outcome.draftId,
      };
    },
  });

  registerMcpTool({
    name: "cancel_draft",
    title: "Cancelar un borrador pendiente",
    description:
      "Cancela un borrador en estado needs_info, ready o stale que ya no se va a ejecutar.",
    category: "draft",
    permission: "write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.object({
      draftId: z.string().describe("UUID del borrador a cancelar"),
    }),
    handler: async ({ draftId }, { actor }) => {
      const res = await cancelAgentDraft({ draftId, actor });
      return {
        data: res as unknown as Record<string, unknown>,
        summary: res.message,
        draftId,
      };
    },
  });
}
