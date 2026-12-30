"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth-guard";
import { CREDIT_RATE_ERROR, isValidMonthlyRate } from "@/lib/credit/rate";
import * as policyService from "@/services/policy-service";

export async function getCreditPoliciesAction() {
  try {
    const data = await policyService.getCreditPolicies();
    return { success: true as const, data };
  } catch (error) {
    console.error("Error fetching credit policies:", error);
    return { success: false as const, error: "Error cargando políticas de crédito" };
  }
}

export async function getAllPoliciesAction() {
  try {
    await requireAdmin();
    const data = await policyService.getAllPolicies();
    return { success: true as const, data };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error cargando políticas",
    };
  }
}

const updatePolicySchema = z.object({
  key: z.string().min(2).max(100),
  value: z.union([z.number().finite(), z.string(), z.boolean()]),
  description: z.string().max(400).optional(),
});

export async function updatePolicyAction(input: unknown) {
  try {
    await requireAdmin();
    const parsed = updatePolicySchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false as const,
        error: parsed.error.issues[0]?.message ?? "Datos inválidos",
      };
    }

    const { key, value, description } = parsed.data;
    if (key === "credit.monthlyRate" && (typeof value !== "number" || !isValidMonthlyRate(value))) {
      return {
        success: false as const,
        error: `${CREDIT_RATE_ERROR}. Escríbela como fracción (ej. 0.05 para 5%)`,
      };
    }
    if (
      (key === "credit.defaultTermMonths" || key === "credit.maxTermMonths") &&
      (typeof value !== "number" || value < 1 || value > 120)
    ) {
      return { success: false as const, error: "El plazo debe estar entre 1 y 120 meses" };
    }
    if (key === "agent.confirmAboveCOP" && (typeof value !== "number" || value < 0)) {
      return { success: false as const, error: "El umbral de confirmación debe ser ≥ 0" };
    }

    const saved = await policyService.setPolicy(key, value, description);
    revalidatePath("/settings/agentes");
    revalidatePath("/pos");
    return { success: true as const, data: saved };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error actualizando política",
    };
  }
}
