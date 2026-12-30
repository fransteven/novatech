import { BRAND } from "@/config/brand";
import {
  BUSINESS_RULES,
  BusinessContextTopic,
  BusinessRule,
  getRulesByArea,
} from "./catalog";

export interface PolicyValuesMap {
  "credit.monthlyRate": number;
  "credit.defaultTermMonths": number;
  "credit.maxTermMonths": number;
  "credit.expiresInDays": number;
  "warranty.defaultMonths": number;
  "agent.confirmAboveCOP": number;
  "agent.backdateDaysWithoutConfirm": number;
  [key: string]: unknown;
}

export const DEFAULT_POLICY_VALUES: PolicyValuesMap = {
  "credit.monthlyRate": 0.05,
  "credit.defaultTermMonths": 6,
  "credit.maxTermMonths": 60,
  "credit.expiresInDays": 30,
  "warranty.defaultMonths": 3,
  "agent.confirmAboveCOP": 5_000_000,
  "agent.backdateDaysWithoutConfirm": 7,
};

export interface RenderContextOptions {
  policies?: Partial<PolicyValuesMap>;
  knowledgeFacts?: Array<{ topic: string; title: string; content: string }>;
}

const ENFORCEMENT_LABEL: Record<BusinessRule["enforcement"], string> = {
  B: "[B] Bloquea en servidor",
  P: "[P] Pide en missing",
  A: "[A] Advierte / escala",
  C: "[C] Conocimiento",
  "B/P": "[B/P] Bloquea o pide",
  "P/A": "[P/A] Pide / advierte",
};

function formatCOP(amount: number): string {
  return `$${Math.round(amount).toLocaleString("es-CO")}`;
}

function renderRuleList(rules: readonly BusinessRule[]): string {
  return rules
    .map(
      (r) =>
        `- **${r.id}** (${ENFORCEMENT_LABEL[r.enforcement]}) — **${r.title}**: ${r.text}`,
    )
    .join("\n");
}

function renderPoliciesBlock(policies: PolicyValuesMap, keys?: string[]): string {
  const targetKeys = keys ?? Object.keys(DEFAULT_POLICY_VALUES);
  const lines = targetKeys
    .filter((k) => k in policies)
    .map((k) => {
      const val = policies[k];
      if (k === "credit.monthlyRate" && typeof val === "number") {
        return `- \`${k}\`: ${val} (${(val * 100).toFixed(2)}% mensual)`;
      }
      if (k === "agent.confirmAboveCOP" && typeof val === "number") {
        return `- \`${k}\`: ${formatCOP(val)} COP`;
      }
      return `- \`${k}\`: ${JSON.stringify(val)}`;
    });
  return lines.length > 0 ? `### Políticas vigentes\n${lines.join("\n")}` : "";
}

function renderKnowledgeBlock(
  topic: BusinessContextTopic,
  facts?: Array<{ topic: string; title: string; content: string }>,
): string {
  if (!facts || facts.length === 0) return "";
  const matched = facts.filter(
    (f) => f.topic === topic || f.topic === "general" || topic === "overview",
  );
  if (matched.length === 0) return "";
  return [
    `### Hechos del negocio (${BRAND.name})`,
    ...matched.map((f) => `- **${f.title}**: ${f.content}`),
  ].join("\n");
}

export function renderBusinessContext(
  topic: BusinessContextTopic,
  options: RenderContextOptions = {},
): string {
  const policies: PolicyValuesMap = {
    ...DEFAULT_POLICY_VALUES,
    ...(options.policies ?? {}),
  };

  const sections: string[] = [];

  switch (topic) {
    case "overview": {
      sections.push(`# Contexto de negocio — ${BRAND.name}`);
      sections.push(
        `${BRAND.name} es un negocio de venta al detal de tecnología y electrónica (equipos serializados con IMEI/serial y accesorios no serializados). Opera en pesos colombianos (COP enteros) y zona horaria \`America/Bogota\`.`,
      );
      sections.push(
        `## Flujo obligatorio de operación para agentes\n1. **Consultar / empatar** (\`list_accounts\`, \`find_customers\`, \`match_payment\`, \`search_inventory\`, \`simulate_credit\`).\n2. **Preparar borrador** (\`prepare_*\`): valida reglas, devuelve \`checks\`, \`missing\`, \`preview\` y \`draftId\`.\n3. **Confirmar con doble verificación** (\`commit_draft\`): completar \`expected\` releyendo la evidencia original (no copiando el preview). Si \`requiresUserConfirmation\` es true, confirmar primero con el socio y enviar \`userConfirmed: true\`.`,
      );
      sections.push(renderPoliciesBlock(policies));
      sections.push(
        `## Reglas generales\n${renderRuleList(getRulesByArea("general"))}`,
      );
      sections.push(
        `## Catálogo completo (${BUSINESS_RULES.length} reglas)\nUsa \`get_business_context\` con un topic específico: \`inventario_y_compras\`, \`compra_usados\`, \`ventas\`, \`parte_de_pago\`, \`creditos\`, \`pagos\`, \`prestamos\`, \`caja_y_gastos\`, \`contabilidad\`, \`documentos_ficticios\`, \`glosario\`, \`playbooks\`.`,
      );
      break;
    }

    case "inventario_y_compras": {
      sections.push(`# Inventario y Compras — ${BRAND.name}`);
      sections.push(renderRuleList(getRulesByArea("inventario_y_compras")));
      sections.push(renderPoliciesBlock(policies, ["warranty.defaultMonths"]));
      break;
    }

    case "compra_usados": {
      const usedRules = BUSINESS_RULES.filter((r) =>
        ["R-INV-02", "R-INV-04", "R-COM-01", "R-COM-02"].includes(r.id),
      );
      sections.push(`# Compra de Equipos Usados — ${BRAND.name}`);
      sections.push(
        "Aplica a cualquier tipo de producto usado (consolas, celulares, relojes, etc.). No hay peritaje ni checklist en el sistema: basta `condition: 'used'`, la garantía pactada y el serial real o provisional (`SN-FIC-XXXXXX`). El `%` de batería y las notas de estado son opcionales.",
      );
      sections.push(renderRuleList(usedRules));
      break;
    }

    case "ventas": {
      sections.push(`# Ventas — ${BRAND.name}`);
      sections.push(renderRuleList(getRulesByArea("ventas")));
      break;
    }

    case "parte_de_pago": {
      const tradeInRules = BUSINESS_RULES.filter((r) =>
        ["R-VEN-01", "R-VEN-02", "R-VEN-03", "R-VEN-06", "R-COM-02"].includes(r.id),
      );
      sections.push(`# Parte de Pago (Trade-in) — ${BRAND.name}`);
      sections.push(
        "Cuando un cliente entrega un equipo usado como parte de pago de una compra nueva, el servidor ejecuta en una sola transacción: (1) compra del equipo usado (sin peritaje ni checklist), proveedor espejo `<Cliente> (parte de pago)` y factura `FIC-XXXXXXX`; (2) venta del equipo saliente con dos pagos (dinero real en cuenta + valor acreditado por el equipo recibido).",
      );
      sections.push(renderRuleList(tradeInRules));
      break;
    }

    case "creditos": {
      sections.push(`# Créditos (Apartado tipo crédito) — ${BRAND.name}`);
      sections.push(renderRuleList(getRulesByArea("creditos")));
      sections.push(
        renderPoliciesBlock(policies, [
          "credit.monthlyRate",
          "credit.defaultTermMonths",
          "credit.maxTermMonths",
          "credit.expiresInDays",
        ]),
      );
      sections.push(
        `### Ejemplo de referencia (tasa ilustrativa 5% mensual, sistema francés; la sugerida es la de la política de arriba y puede pactarse otra mayor al 3%)\nPrecio de contado $4.000.000, cuota inicial $1.000.000, plazo 6 meses, tasa 5% mensual:\n- Capital financiado: $3.000.000\n- Cuota fija: 3.000.000 × 0,05 / (1 − 1,05⁻⁶) = 591.052,40 → **$591.052**\n- Total de las 6 cuotas: **$3.546.314** (la última ajusta el residuo)\n- Total intereses: **$546.314**`,
      );
      break;
    }

    case "pagos": {
      sections.push(`# Pagos de Clientes — ${BRAND.name}`);
      sections.push(renderRuleList(getRulesByArea("pagos")));
      sections.push(
        renderPoliciesBlock(policies, [
          "agent.confirmAboveCOP",
          "agent.backdateDaysWithoutConfirm",
        ]),
      );
      break;
    }

    case "prestamos": {
      const loanRules = BUSINESS_RULES.filter((r) =>
        ["R-PAG-01", "R-PAG-02", "R-PAG-03", "R-PAG-05", "R-PAG-06", "R-PAG-07", "R-PAG-08"].includes(
          r.id,
        ),
      );
      sections.push(`# Préstamos y Acreedores — ${BRAND.name}`);
      sections.push(
        "- **Préstamos (`loans`)**: dinero que el negocio presta a terceros con tasa propia. Los pagos entrantes siguen las mismas reglas que créditos (`cuota`, `abono_cuota`, `solo_interes`, `abono_capital`). Los agentes no crean préstamos nuevos.\n- **Acreedores (`creditors`)**: personas o entidades que le prestan dinero al negocio. Los pagos son salientes (`prepare_outgoing_payment`).",
      );
      sections.push(renderRuleList(loanRules));
      break;
    }

    case "caja_y_gastos": {
      sections.push(`# Caja y Gastos — ${BRAND.name}`);
      sections.push(renderRuleList(getRulesByArea("caja_y_gastos")));
      break;
    }

    case "contabilidad": {
      const accRules = BUSINESS_RULES.filter((r) =>
        ["R-CON-01", "R-CRE-07", "R-GAS-02", "R-COM-04", "R-GEN-01"].includes(r.id),
      );
      sections.push(`# Contabilidad y Devengo — ${BRAND.name}`);
      sections.push(renderRuleList(accRules));
      break;
    }

    case "documentos_ficticios": {
      const ficRules = BUSINESS_RULES.filter((r) =>
        ["R-INV-02", "R-INV-03", "R-COM-02", "R-VEN-04"].includes(r.id),
      );
      sections.push(`# Convención de Documentos Ficticios y Provisionales — ${BRAND.name}`);
      sections.push(
        "- **Clientes sin documento**: `FIC-XXXXXX` (6 dígitos, ej. `FIC-000001`). Lo asigna el servidor automáticamente.\n- **Facturas de compra sin factura legal**: `FIC-XXXXXXX` (7 dígitos, ej. `FIC-0000001`). Lo asigna el servidor automáticamente.\n- **Equipos serializados sin IMEI disponible aún (en tránsito)**: `SN-FIC-XXXXXX` (6 dígitos, ej. `SN-FIC-000001`).\n- **No serializados**: siempre `NULL`.",
      );
      sections.push(renderRuleList(ficRules));
      break;
    }

    case "glosario": {
      sections.push(`# Glosario — ${BRAND.name}`);
      sections.push(
        [
          "- **Apartado (`apartado`)**: reserva sin interés donde el cliente abona hasta completar el 100% del precio y entonces se convierte en venta.",
          "- **Crédito (`credito`)**: apartado financiado en cuotas fijas (sistema francés) sobre precio menos cuota inicial.",
          "- **Préstamo (`loan`)**: dinero prestado por el negocio a un tercero con cronograma francés.",
          "- **Acreedor (`creditor`)**: tercero que prestó dinero al negocio (pasivo por pagar).",
          "- **GMF (4x1000)**: gravamen a los movimientos financieros bancarios en Colombia (0,4%). En compras va en `extraCosts`.",
          "- **WAC**: costo promedio ponderado (Weighted Average Cost) usado en productos no serializados.",
          "- **Parte de pago (trade-in)**: equipo usado recibido del cliente para abonar a la compra de otro equipo.",
          "- **SRTM**: consulta de IMEI en lista negra oficial en Colombia (imeicolombia.com.co).",
          "- **LCI**: Liquid Contact Indicator (detector de humedad en la bandeja SIM).",
        ].join("\n"),
      );
      break;
    }

    case "playbooks": {
      sections.push(`# Playbooks Operativos — ${BRAND.name}`);
      sections.push(
        [
          "## 1. Registrar un pago desde comprobante/pantallazo",
          "1. Extraer de la imagen/texto: monto entero COP, fecha real (`YYYY-MM-DD`), nombre/teléfono/cédula del pagador, banco/titular destino y referencia bancaria.",
          "2. Llamar `match_payment` con `direction: 'in'` y los datos extraídos.",
          "3. Si `missing` no está vacío o la cuenta destino es ambigua (ej. 'Nequi' sin titular), preguntar exactamente los campos faltantes.",
          "4. Si el pago cubre múltiples cuotas (`R-PAG-03`), preparar un borrador por cuota en orden de la más vencida y preguntar por cualquier excedente.",
          "5. Llamar `prepare_incoming_payment` → verificar preview y `checks` → si `requiresUserConfirmation` es true, pedir confirmación al socio → llamar `commit_draft` rellenando `expected` desde la evidencia original.",
          "",
          "## 2. Registrar ingreso de mercancía / compra",
          "1. Nunca buscar ingreso manual: todo ingreso con costo es `prepare_purchase` (`R-INV-01`).",
          "2. Buscar producto en catálogo (`search_inventory`) y cuentas (`list_accounts`).",
          "3. Si el equipo es usado, enviar `condition: 'used'` y la garantía pactada (sin peritaje ni checklist; aplica a consolas, celulares o cualquier producto).",
          "4. Si se pagó desde cuenta bancaria, confirmar si aplica GMF 4x1000 en `extraCosts` (`R-COM-04`).",
          "5. Preparar con `prepare_purchase` y ejecutar con `commit_draft`. El recibo lista cada unidad creada con su `productItemId` y serial.",
          "",
          "## 3. Cotizar y crear un crédito",
          "1. Llamar `simulate_credit` con precio de contado, cuota inicial y plazo (o cuota objetivo).",
          "2. Verificar inventario (`search_inventory`) y cliente (`find_customers`).",
          "3. Preparar con `prepare_layaway` (`type: 'credito'`) usando el `productItemId` (o serial exacto) de la unidad y la cuota inicial realmente pagada; ejecutar con `commit_draft`.",
          "4. En un crédito el equipo se entrega al cliente al crearlo: la unidad sale del stock disponible vinculada al crédito (no queda pendiente de recoger).",
          "",
          "### Crédito pactado por cuota",
          "Si el socio pactó \"N cuotas de $X\", envía `agreedInstallmentCOP` + `termMonths` (una sola unidad): el precio de venta = cuota inicial + valor presente de las cuotas a la tasa del crédito (la sugerida por política, o `requestedMonthlyRate` si el socio pactó otra > 3%).",
          "",
          "## 4. Registrar venta con parte de pago",
          "1. Verificar unidad saliente (`search_inventory`) y costo (`R-VEN-01`).",
          "2. Recopilar producto, serial (o provisional) y valor de retoma del equipo recibido.",
          "3. Preparar con `prepare_sale` incluyendo `tradeIn` y ejecutar con `commit_draft`.",
          "",
          "## 5. Compra para un cliente (compra + venta / crédito / apartado)",
          "Flujo repetitivo: se compra un equipo (nuevo o usado, de cualquier tipo) para un cliente concreto. Usa `prepare_purchase_and_sell` + `commit_draft`: compra y entrega quedan en UNA transacción; si algo falla no se registra nada (ni unidad, ni egreso, ni crédito).",
          "1. `list_accounts`, `search_inventory` (producto existente o `newProduct`) y `find_customers`.",
          "2. `mode`: 'contado' (con `salePayments`), 'credito' (con `initialDepositCOP` real y `termMonths`, o `agreedInstallmentCOP`) o 'sin_interes' (apartado con `initialDepositCOP` y `expiresAt`).",
          "3. El abono del cliente puede usarse para pagar al proveedor desde la misma cuenta: el servidor lo suma al saldo disponible.",
          "4. Revisar `preview` (costo aterrizado, margen, tasa, cuota, total a pagar) y confirmar. `expected` = precio total al cliente, cliente, cuenta donde entró su dinero y fecha.",
        ].join("\n"),
      );
      break;
    }
  }

  const knowledgeBlock = renderKnowledgeBlock(topic, options.knowledgeFacts);
  if (knowledgeBlock) {
    sections.push(knowledgeBlock);
  }

  return sections.filter(Boolean).join("\n\n");
}
