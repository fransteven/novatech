import { z } from "zod";
import { registerMcpTool } from "@/mcp/registry";
import { McpDomainError } from "@/mcp/errors";
import { formatBogotaHumanDate, parseBogotaIsoDate } from "@/mcp/sanitize";
import { BUSINESS_CONTEXT_TOPICS } from "@/lib/business-rules/catalog";
import { renderBusinessContext } from "@/lib/business-rules/render";
import { CREDIT_RATE_ERROR, resolveCreditRate } from "@/lib/credit/rate";
import { simulateCredit } from "@/lib/credit/simulator";
import { getCreditPolicies, getPoliciesMap } from "@/services/policy-service";
import { listAgentKnowledge } from "@/services/agent-service";
import { getCashAccountsWithBalance } from "@/services/cash-service";
import {
  findCustomersForAgent,
  getFinancialSummaryForAgent,
  searchInventoryForAgent,
  searchTransactionsForAgent,
} from "@/services/agent-query-service";
import { matchPayment } from "@/services/payment-matching-service";
import { getReceivablesBoard } from "@/services/receivables-service";
import { bogotaDateKey } from "@/lib/credit/daily-board";

let registered = false;

export function registerReadTools(): void {
  if (registered) return;
  registered = true;

  // 1. get_business_context
  registerMcpTool({
    name: "get_business_context",
    title: "Obtener contexto y reglas de negocio",
    description:
      "Devuelve el catálogo oficial de reglas de negocio, políticas vigentes y hechos del negocio por tema. Úsalo ante cualquier duda operativa.",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({
      topic: z
        .enum([
          "overview",
          "inventario_y_compras",
          "compra_usados",
          "ventas",
          "parte_de_pago",
          "creditos",
          "pagos",
          "prestamos",
          "caja_y_gastos",
          "contabilidad",
          "documentos_ficticios",
          "glosario",
          "playbooks",
        ])
        .describe("Tema de contexto a consultar"),
    }),
    handler: async ({ topic }) => {
      const [policies, knowledge] = await Promise.all([
        getPoliciesMap(),
        listAgentKnowledge(true),
      ]);
      const markdown = renderBusinessContext(topic, {
        policies,
        knowledgeFacts: knowledge.map((k) => ({
          topic: k.topic,
          title: k.title,
          content: k.content,
        })),
      });
      return {
        data: {
          topic,
          availableTopics: BUSINESS_CONTEXT_TOPICS,
          markdown,
        },
        summary: `Contexto de negocio cargado para "${topic}"`,
      };
    },
  });

  // 2. list_accounts
  registerMcpTool({
    name: "list_accounts",
    title: "Listar cuentas de caja",
    description:
      "Lista todas las cuentas activas con banco, titular, alias y saldo actual en COP enteros.",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({}),
    handler: async () => {
      const { accounts, totalBalance } = await getCashAccountsWithBalance();
      return {
        data: {
          totalBalanceCOP: Math.round(totalBalance),
          count: accounts.length,
          accounts: accounts.map((a) => ({
            id: a.id,
            name: a.name,
            type: a.type,
            bank: a.bank,
            holderName: a.holderName,
            aliases: a.aliases,
            currency: a.currency,
            balanceCOP: Math.round(a.balance),
          })),
        },
        summary: `${accounts.length} cuentas activas (saldo total $${Math.round(totalBalance).toLocaleString("es-CO")})`,
      };
    },
  });

  // 3. find_customers
  registerMcpTool({
    name: "find_customers",
    title: "Buscar clientes y vista 360",
    description:
      "Busca clientes por tokens de nombre (sin tildes), cédula o teléfono, o consulta uno por customerId. Con 1 resultado devuelve vista 360 (créditos, apartados, préstamos, cuotas, ventas y garantías).",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({
      query: z
        .string()
        .optional()
        .describe("Nombre parcial, cédula (o FIC-) o teléfono del cliente"),
      customerId: z
        .string()
        .optional()
        .describe("UUID exacto del cliente para obtener su vista 360 directa"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe("Máximo de resultados (por defecto 10)"),
    }),
    handler: async ({ query, customerId, limit }) => {
      if (!query?.trim() && !customerId?.trim()) {
        throw new McpDomainError(
          "Debes enviar `query` o `customerId` para buscar clientes.",
          "VALIDATION_ERROR",
        );
      }
      const res = await findCustomersForAgent({ query, customerId, limit });
      return {
        data: res as unknown as Record<string, unknown>,
        summary: `${res.count} cliente(s) encontrado(s)${res.view360 ? ` (vista 360 de ${res.view360.customer.name})` : ""}`,
      };
    },
  });

  // 4. match_payment
  registerMcpTool({
    name: "match_payment",
    title: "Empatar comprobante de pago con obligaciones",
    description:
      "Analiza un pago entrante (cliente) o saliente (proveedor/acreedor), rankea candidatos con confianza, construye plan de imputación multi-cuota (R-PAG-03), resuelve la cuenta (R-CAJ-01), detecta duplicados (R-PAG-05) y lista campos faltantes.",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({
      direction: z
        .enum(["in", "out"])
        .describe("'in' = pago recibido de cliente; 'out' = pago a proveedor o acreedor"),
      amountCOP: z
        .number()
        .int()
        .positive()
        .describe("Monto del pago en pesos colombianos enteros (COP)"),
      occurredAt: z
        .string()
        .optional()
        .describe("Fecha real del pago en formato ISO YYYY-MM-DD (zona Bogotá)"),
      payerName: z
        .string()
        .optional()
        .describe("Nombre del pagador (en 'in') o beneficiario (en 'out')"),
      payerDocument: z.string().optional().describe("Cédula o documento si aparece"),
      payerPhone: z.string().optional().describe("Teléfono si aparece"),
      channel: z
        .enum(["cash", "transfer", "card", "wallet"])
        .optional()
        .describe("Medio de pago"),
      destinationHint: z
        .string()
        .optional()
        .describe("Pista de la cuenta destino u origen (ej. 'Nequi Juan Diego', 'Lulo Mireya')"),
      referenceCode: z
        .string()
        .optional()
        .describe("Referencia bancaria o comprobante si existe"),
    }),
    handler: async (args) => {
      const result = await matchPayment(args);
      return {
        data: {
          ...result,
          occurredAtHuman: result.occurredAtBogota
            ? formatBogotaHumanDate(result.occurredAtBogota)
            : null,
        },
        summary: `Match ${args.direction} $${args.amountCOP.toLocaleString("es-CO")}: ${result.candidates.length} candidato(s), ${result.missing.length} dato(s) faltante(s)`,
        activityStatus: result.missing.length > 0 ? "needs_info" : "ok",
      };
    },
  });

  // 5. simulate_credit
  registerMcpTool({
    name: "simulate_credit",
    title: "Simular crédito (sistema francés)",
    description:
      "Simula un crédito con la tasa sugerida por política o la que pacte el socio (`requestedMonthlyRate`, siempre mayor al 3%), precio de contado y sistema francés (R-CRE-01 a R-CRE-05). Si se pasa `targetInstallmentCOP`, sugiere el plazo que logra esa cuota.",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({
      priceCOP: z
        .number()
        .int()
        .positive()
        .describe("Precio de venta de contado en COP enteros"),
      downPaymentCOP: z
        .number()
        .int()
        .min(0)
        .describe("Cuota inicial en COP enteros (0 si no hay cuota inicial)"),
      termMonths: z
        .number()
        .int()
        .min(1)
        .max(60)
        .optional()
        .describe("Plazo en meses (si se omite, se usa targetInstallmentCOP o default de política)"),
      targetInstallmentCOP: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cuota mensual objetivo deseada por el cliente (simulador inverso)"),
      requestedMonthlyRate: z
        .number()
        .optional()
        .describe("Tasa mensual pactada como fracción (0.06 = 6%), siempre mayor a 0.03. Envíala solo si el socio la indicó; omitida = tasa sugerida por política (R-CRE-02)"),
      unitCostCOP: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Costo de la unidad (opcional) para validar R-VEN-01"),
      startDate: z
        .string()
        .optional()
        .describe("Fecha base YYYY-MM-DD (opcional, por defecto hoy)"),
    }),
    handler: async (args) => {
      const policy = await getCreditPolicies();
      const startDate = args.startDate
        ? parseBogotaIsoDate(args.startDate) ?? new Date()
        : new Date();

      const rate = resolveCreditRate(args.requestedMonthlyRate, policy.monthlyRate);
      if (!rate.valid) {
        throw new McpDomainError(CREDIT_RATE_ERROR, "VALIDATION_ERROR", { ruleId: "R-CRE-02" });
      }

      const sim = simulateCredit({
        priceCOP: args.priceCOP,
        downPaymentCOP: args.downPaymentCOP,
        termMonths: args.termMonths,
        targetInstallmentCOP: args.targetInstallmentCOP,
        monthlyRate: rate.monthlyRate,
        defaultTermMonths: policy.defaultTermMonths,
        maxTermMonths: policy.maxTermMonths,
        startDate,
        unitCostCOP: args.unitCostCOP,
      });

      return {
        data: {
          ...sim,
          schedule: sim.schedule.map((s) => ({
            number: s.number,
            dueDateBogota: bogotaDateKey(s.dueDate),
            dueDateHuman: formatBogotaHumanDate(s.dueDate),
            principalCOP: s.principal,
            interestCOP: s.interest,
            totalAmountCOP: s.totalAmount,
            remainingBalanceCOP: s.remainingBalance,
          })),
        },
        summary: `Crédito simulado: capital $${sim.principalCOP.toLocaleString("es-CO")} a ${sim.termMonths}m → cuota $${sim.installmentCOP.toLocaleString("es-CO")}`,
      };
    },
  });

  // 6. search_inventory
  registerMcpTool({
    name: "search_inventory",
    title: "Buscar inventario (productos y seriales/IMEI)",
    description:
      "Busca productos y unidades físicas serializadas por nombre, IMEI, serial o SKU, devolviendo stock disponible, condición, precio sugerido y costo.",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({
      query: z.string().describe("Nombre del producto, IMEI, serial o SKU (vacío lista disponibles)"),
      limit: z.number().int().min(1).max(50).optional().describe("Máximo de resultados (default 15)"),
    }),
    handler: async ({ query, limit }) => {
      const res = await searchInventoryForAgent(query, limit ?? 15);
      return {
        data: res as unknown as Record<string, unknown>,
        summary: `${res.units.length} unidad(es) y ${res.products.length} producto(s) encontrados para "${query}"`,
      };
    },
  });

  // 7. search_transactions
  registerMcpTool({
    name: "search_transactions",
    title: "Consultar transacciones y bitácora",
    description:
      "Busca registros históricos en ventas, compras, movimientos de caja, gastos o actividad de agentes por rango de fechas, cuenta, cliente o texto.",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({
      kind: z
        .enum(["sales", "purchases", "cash_movements", "expenses", "agent_activity"])
        .describe("Tipo de transacción a consultar"),
      from: z.string().optional().describe("Fecha inicio inclusiva YYYY-MM-DD (Bogotá)"),
      to: z.string().optional().describe("Fecha fin inclusiva YYYY-MM-DD (Bogotá)"),
      accountId: z.string().optional().describe("UUID de cuenta de caja (para cash_movements)"),
      customerId: z.string().optional().describe("UUID de cliente (para sales)"),
      text: z.string().optional().describe("Texto libre de búsqueda (cliente, factura, nota, referencia)"),
      limit: z.number().int().min(1).max(100).optional().describe("Límite de filas (default 25)"),
    }),
    handler: async (args) => {
      const from = args.from
        ? new Date(`${args.from.trim().slice(0, 10)}T00:00:00-05:00`)
        : undefined;
      const to = args.to
        ? new Date(
            new Date(`${args.to.trim().slice(0, 10)}T00:00:00-05:00`).getTime() +
              24 * 60 * 60 * 1000,
          )
        : undefined;

      const res = await searchTransactionsForAgent({
        kind: args.kind,
        from,
        to,
        accountId: args.accountId,
        customerId: args.customerId,
        text: args.text,
        limit: args.limit,
      });

      return {
        data: res as unknown as Record<string, unknown>,
        summary: `${res.count} registro(s) en ${args.kind}`,
      };
    },
  });

  // 8. get_collections_board
  registerMcpTool({
    name: "get_collections_board",
    title: "Tablero de cobranza (hoy, mora y próximos)",
    description:
      "Devuelve las obligaciones por cobrar (créditos, préstamos y apartados) clasificadas en vencen hoy, en mora y próximos días en calendario America/Bogota, con saldo real descontando abonos parciales.",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({
      date: z
        .string()
        .optional()
        .describe("Fecha de referencia YYYY-MM-DD en Bogotá (por defecto hoy)"),
      upcomingDays: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe("Ventana de días para 'próximos' (default 3)"),
    }),
    handler: async ({ date, upcomingDays }) => {
      const refDate = date ? parseBogotaIsoDate(date) ?? new Date() : new Date();
      const board = await getReceivablesBoard(refDate, upcomingDays ?? 3);

      return {
        data: {
          dateKey: board.dateKey,
          dateHuman: formatBogotaHumanDate(board.dateKey),
          upcomingDays: board.upcomingDays,
          totals: board.totals,
          enMora: board.enMora.map((r) => ({
            ...r,
            dueDateHuman: formatBogotaHumanDate(r.dueDateBogota),
          })),
          vencenHoy: board.vencenHoy.map((r) => ({
            ...r,
            dueDateHuman: formatBogotaHumanDate(r.dueDateBogota),
          })),
          porVencer: board.porVencer.map((r) => ({
            ...r,
            dueDateHuman: formatBogotaHumanDate(r.dueDateBogota),
          })),
        },
        summary: `Cobranza ${board.dateKey}: ${board.enMora.length} mora, ${board.vencenHoy.length} hoy, ${board.porVencer.length} próximos`,
      };
    },
  });

  // 9. get_financial_summary
  registerMcpTool({
    name: "get_financial_summary",
    title: "Resumen financiero del período",
    description:
      "Consolida utilidades, flujo de caja, saldo en cuentas, cartera por cobrar y cuentas por pagar (proveedores y acreedores) en un rango de fechas.",
    category: "read",
    permission: "read",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({
      from: z.string().describe("Fecha inicial inclusiva YYYY-MM-DD (Bogotá)"),
      to: z.string().describe("Fecha final inclusiva YYYY-MM-DD (Bogotá)"),
    }),
    handler: async ({ from, to }) => {
      const fromDate = new Date(`${from.trim().slice(0, 10)}T00:00:00-05:00`);
      const toDate = new Date(`${to.trim().slice(0, 10)}T23:59:59.999-05:00`);
      if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
        throw new McpDomainError(
          "Las fechas `from` y `to` deben tener formato YYYY-MM-DD válido.",
          "VALIDATION_ERROR",
        );
      }

      const summary = await getFinancialSummaryForAgent(fromDate, toDate);
      return {
        data: summary as unknown as Record<string, unknown>,
        summary: `Resumen financiero ${summary.period.from} a ${summary.period.to}`,
      };
    },
  });
}
