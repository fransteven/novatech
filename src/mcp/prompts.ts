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
              "2. Si es un equipo usado (consola, celular, etc.), envía `condition: 'used'` y la garantía pactada; no hay peritaje ni checklist.",
              "3. Si no hay factura legal, deja `invoiceNumber` vacío para asignar `FIC-XXXXXXX` (R-COM-02).",
              "4. Si se paga desde cuenta bancaria, confirma si aplica GMF 4x1000 en `extraCosts` (R-COM-04).",
              "5. Prepara con `prepare_purchase` y confirma con `commit_draft`. El recibo lista el `productItemId` de cada unidad creada.",
              "Si el equipo se compró para entregarlo de una vez a un cliente (contado, crédito o apartado), usa `prepare_purchase_and_sell` en lugar de este flujo.",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "compra_para_cliente",
    {
      title: "Compra a proveedor + venta, crédito o apartado al cliente",
      description: `Flujo repetitivo de ${BRAND.name}: se compra un equipo para un cliente y se le entrega en la misma operación.`,
      argsSchema: z.object({
        detalle: z.string().optional().describe("Detalle: proveedor, equipo, costo, cliente, precio y forma de pago"),
      }),
    },
    ({ detalle }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Registra en ${BRAND.name} una compra a proveedor que se entrega a un cliente, en UNA sola operación con \`prepare_purchase_and_sell\`.`,
              detalle ? `Detalle: ${detalle}` : "",
              "Pasos:",
              "1. `list_accounts` (cuentas con titular), `search_inventory` (¿el producto ya existe? si no, `newProduct`) y `find_customers` (cliente existente).",
              "2. Elige `mode`: 'contado' (pagó todo), 'credito' (financiado; el equipo queda entregado) o 'sin_interes' (apartado; se entrega al liquidar).",
              "3. Compra: proveedor, fecha real, costo, condición ('used' si es usado, sin peritaje), garantía y serial real o `useProvisionalSerials: true`. Si el proveedor se pagó desde banco, pregunta por el 4x1000.",
              "4. Cliente: precio de contado por línea (`salePriceCOP`) o, en crédito de una unidad, la cuota pactada (`agreedInstallmentCOP` + `termMonths`). Pregunta el abono inicial real: 0 solo si confirmó que no hubo.",
              "5. Revisa `preview` (tasa, cuota, total a pagar, margen) y confirma con `commit_draft`. El recibo trae la compra, el `productItemId` de cada unidad y el crédito/venta/apartado.",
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
              "3. Si incluye parte de pago (R-VEN-06), recopila producto, serial (o provisional) y valor de retoma del equipo recibido.",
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
