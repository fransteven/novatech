import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BRAND } from "@/config/brand";

export function registerMcpPrompts(server: McpServer): void {
  server.registerPrompt(
    "registrar_pago",
    {
      title: "Registrar pago desde comprobante o mensaje",
      description: `Flujo guiado para registrar un pago entrante o saliente en ${BRAND.name}.`,
      argsSchema: z.object({
        evidencia: z
          .string()
          .optional()
          .describe("Texto o resumen del comprobante/pantallazo enviado por el socio"),
      }),
    },
    ({ evidencia }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Registra el siguiente pago en ${BRAND.name} siguiendo estrictamente las reglas de negocio:`,
              evidencia ? `Evidencia: ${evidencia}` : "(Adjunto o en el mensaje anterior)",
              "Pasos obligatorios:",
              "1. Extrae monto entero COP, fecha real (YYYY-MM-DD), nombre/cédula/teléfono del pagador, banco/titular destino y referencia.",
              "2. Llama `match_payment`. Si falta algún dato o la cuenta es ambigua (R-CAJ-01), pregunta solo lo indicado en `missing`.",
              "3. Si cubre varias cuotas (R-PAG-03), prepara borradores en orden y pregunta por cualquier excedente.",
              "4. Llama `prepare_incoming_payment` (o `prepare_outgoing_payment`) y revisa `checks` y `requiresUserConfirmation`.",
              "5. Llama `commit_draft` llenando `expected` releyendo la evidencia original (no copiando el preview) y presenta el recibo final.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "registrar_compra",
    {
      title: "Registrar compra / ingreso de inventario",
      description: `Flujo guiado para registrar una compra de mercancía nueva o usada en ${BRAND.name}.`,
      argsSchema: z.object({
        detalle: z.string().optional().describe("Detalle de la compra o factura"),
      }),
    },
    ({ detalle }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Registra una compra en ${BRAND.name} (R-INV-01: todo ingreso de inventario con costo es una compra).`,
              detalle ? `Detalle: ${detalle}` : "",
              "Pasos:",
              "1. Consulta `search_inventory` y `list_accounts`.",
              "2. Si es un equipo usado (R-COM-06), exige y verifica el checklist completo y % de batería.",
              "3. Si no hay factura legal, deja `invoiceNumber` vacío para asignar `FIC-XXXXXXX` (R-COM-02).",
              "4. Si se paga desde cuenta bancaria, confirma si aplica GMF 4x1000 en `extraCosts` (R-COM-04).",
              "5. Prepara con `prepare_purchase` y confirma con `commit_draft`.",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "registrar_venta",
    {
      title: "Registrar venta (contado o con parte de pago)",
      description: `Flujo guiado para registrar una venta en ${BRAND.name}.`,
      argsSchema: z.object({
        detalle: z.string().optional().describe("Detalle de la venta"),
      }),
    },
    ({ detalle }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Registra una venta en ${BRAND.name}.`,
              detalle ? `Detalle: ${detalle}` : "",
              "Pasos:",
              "1. Busca el equipo/producto con `search_inventory` y el cliente con `find_customers`.",
              "2. Verifica que el precio no esté bajo costo (R-VEN-01) y la unidad esté `available` (R-VEN-02).",
              "3. Si incluye parte de pago (R-VEN-06), recopila checklist de usado (R-COM-06) y valor de retoma.",
              "4. Prepara con `prepare_sale` y confirma con `commit_draft`.",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "cobranza_del_dia",
    {
      title: "Cobranza del día",
      description: `Consulta el tablero de cobranza de hoy, mora y próximos vencimientos en ${BRAND.name}.`,
      argsSchema: z.object({
        fecha: z.string().optional().describe("Fecha opcional YYYY-MM-DD (Bogotá)"),
      }),
    },
    ({ fecha }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Consulta \`get_collections_board\`${fecha ? ` para la fecha ${fecha}` : ""} y entrega un resumen priorizado de mora, vencimientos de hoy y próximos 3 días con montos en COP y teléfonos de contacto.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "cierre_de_caja",
    {
      title: "Resumen y cierre de caja",
      description: `Revisa saldos por cuenta y movimientos del período en ${BRAND.name}.`,
      argsSchema: z.object({
        desde: z.string().optional().describe("Fecha inicial YYYY-MM-DD"),
        hasta: z.string().optional().describe("Fecha final YYYY-MM-DD"),
      }),
    },
    ({ desde, hasta }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Llama \`list_accounts\`, \`search_transactions\` (kind: "cash_movements") y \`get_financial_summary\`${desde && hasta ? ` entre ${desde} y ${hasta}` : " para hoy"} y presenta el cuadre de caja por cuenta y titular.`,
          },
        },
      ],
    }),
  );
}
