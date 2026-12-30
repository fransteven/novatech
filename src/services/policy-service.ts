import { db } from "@/db";
import { businessPolicies } from "@/db/schema/policies";
import { eq } from "drizzle-orm";
import {
  DEFAULT_POLICY_VALUES,
  type PolicyValuesMap,
} from "@/lib/business-rules/render";

export interface PolicyDefinition {
  key: keyof PolicyValuesMap & string;
  defaultValue: number;
  description: string;
}

export const DEFAULT_POLICIES: readonly PolicyDefinition[] = [
  {
    key: "credit.monthlyRate",
    defaultValue: 0.05,
    description: "Tasa de interés mensual sugerida para créditos (sistema francés); se puede pactar otra por crédito, siempre mayor al 3%. Ej: 0.05 = 5%",
  },
  {
    key: "credit.defaultTermMonths",
    defaultValue: 6,
    description: "Plazo sugerido por defecto en meses al crear un crédito",
  },
  {
    key: "credit.maxTermMonths",
    defaultValue: 60,
    description: "Plazo máximo permitido en meses para créditos",
  },
  {
    key: "credit.expiresInDays",
    defaultValue: 30,
    description: "Días por defecto de vigencia/vencimiento referencial al abrir un crédito",
  },
  {
    key: "warranty.defaultMonths",
    defaultValue: 3,
    description: "Meses de garantía por defecto cuando unidad y producto no definen garantía",
  },
  {
    key: "agent.confirmAboveCOP",
    defaultValue: 5_000_000,
    description: "Umbral en COP sobre el cual un agente debe pedir confirmación explícita del socio",
  },
  {
    key: "agent.backdateDaysWithoutConfirm",
    defaultValue: 7,
    description: "Máximo de días hacia atrás permitidos sin requerir confirmación explícita del socio",
  },
] as const;

export interface CreditPolicyConfig {
  monthlyRate: number;
  defaultTermMonths: number;
  maxTermMonths: number;
  expiresInDays: number;
}

export interface AgentPolicyConfig {
  confirmAboveCOP: number;
  backdateDaysWithoutConfirm: number;
}

/**
 * Inserta las políticas por defecto si aún no existen en `business_policies`.
 * Idempotente: no sobreescribe valores ya editados por los socios.
 */
export async function seedDefaultPolicies(): Promise<void> {
  for (const policy of DEFAULT_POLICIES) {
    await db
      .insert(businessPolicies)
      .values({
        key: policy.key,
        value: policy.defaultValue,
        description: policy.description,
      })
      .onConflictDoNothing({ target: businessPolicies.key });
  }
}

export async function getAllPolicies(): Promise<
  Array<{ key: string; value: unknown; description: string; updatedAt: Date }>
> {
  try {
    const rows = await db.select().from(businessPolicies);
    const byKey = new Map(rows.map((r) => [r.key, r]));

    const result: Array<{
      key: string;
      value: unknown;
      description: string;
      updatedAt: Date;
    }> = [];

    for (const def of DEFAULT_POLICIES) {
      const existing = byKey.get(def.key);
      if (existing) {
        result.push(existing);
        byKey.delete(def.key);
      } else {
        result.push({
          key: def.key,
          value: def.defaultValue,
          description: def.description,
          updatedAt: new Date(0),
        });
      }
    }

    for (const extra of byKey.values()) {
      result.push(extra);
    }

    return result;
  } catch {
    return DEFAULT_POLICIES.map((def) => ({
      key: def.key,
      value: def.defaultValue,
      description: def.description,
      updatedAt: new Date(0),
    }));
  }
}

export async function getPoliciesMap(): Promise<PolicyValuesMap> {
  const rows = await getAllPolicies();
  const merged: PolicyValuesMap = { ...DEFAULT_POLICY_VALUES };
  for (const row of rows) {
    merged[row.key] = row.value;
  }
  return merged;
}

export async function getPolicyNumber(
  key: keyof PolicyValuesMap & string,
): Promise<number> {
  const fallback = Number(DEFAULT_POLICY_VALUES[key] ?? 0);
  try {
    const [row] = await db
      .select()
      .from(businessPolicies)
      .where(eq(businessPolicies.key, key))
      .limit(1);
    if (!row) return fallback;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export async function setPolicy(
  key: string,
  value: unknown,
  description?: string,
): Promise<{ key: string; value: unknown; description: string; updatedAt: Date }> {
  const def = DEFAULT_POLICIES.find((p) => p.key === key);
  const resolvedDescription =
    description ?? def?.description ?? `Política personalizada: ${key}`;

  const [saved] = await db
    .insert(businessPolicies)
    .values({
      key,
      value,
      description: resolvedDescription,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: businessPolicies.key,
      set: {
        value,
        description: resolvedDescription,
        updatedAt: new Date(),
      },
    })
    .returning();

  return saved;
}

export async function getCreditPolicies(): Promise<CreditPolicyConfig> {
  const map = await getPoliciesMap();
  return {
    monthlyRate: Number(map["credit.monthlyRate"]) || 0.05,
    defaultTermMonths: Number(map["credit.defaultTermMonths"]) || 6,
    maxTermMonths: Number(map["credit.maxTermMonths"]) || 60,
    expiresInDays: Number(map["credit.expiresInDays"]) || 30,
  };
}

export async function getAgentPolicies(): Promise<AgentPolicyConfig> {
  const map = await getPoliciesMap();
  return {
    confirmAboveCOP: Number(map["agent.confirmAboveCOP"]) || 5_000_000,
    backdateDaysWithoutConfirm:
      Number(map["agent.backdateDaysWithoutConfirm"]) || 7,
  };
}
