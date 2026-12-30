/**
 * rate.ts — Tasa mensual de créditos (R-CRE-02).
 *
 * La tasa se pacta por crédito y siempre debe quedar POR ENCIMA del 3% mensual,
 * que es lo que el negocio paga a sus acreedores: financiar al 3% o menos no
 * deja margen. No hay tope comercial (puede superar el 5%); el máximo de 100%
 * solo atrapa errores de unidad (escribir 6 en vez de 0.06).
 */

/** Piso exclusivo: la tasa debe ser estrictamente mayor. */
export const MIN_MONTHLY_RATE_EXCLUSIVE = 0.03;
export const MAX_MONTHLY_RATE = 1;

export const CREDIT_RATE_ERROR =
  "La tasa mensual del crédito debe ser mayor al 3% (costo de los acreedores) y máximo 100%";

/** Valida la tasa con la precisión que guarda la BD (`numeric(5,4)`): 0.03001 se guardaría como 3%. */
export function isValidMonthlyRate(rate: number): boolean {
  if (!Number.isFinite(rate)) return false;
  const stored = Math.round(rate * 10_000) / 10_000;
  return stored > MIN_MONTHLY_RATE_EXCLUSIVE && rate <= MAX_MONTHLY_RATE;
}

/** 'policy' = tasa sugerida vigente; 'agreed' = tasa que el socio pactó para este crédito. */
export type CreditRateSource = "policy" | "agreed";

export function resolveCreditRate(
  requestedMonthlyRate: number | undefined,
  policyMonthlyRate: number,
): { monthlyRate: number; source: CreditRateSource; valid: boolean } {
  const monthlyRate = requestedMonthlyRate ?? policyMonthlyRate;
  return {
    monthlyRate,
    source: requestedMonthlyRate === undefined ? "policy" : "agreed",
    valid: isValidMonthlyRate(monthlyRate),
  };
}

/**
 * ¿El borrador sigue siendo ejecutable? Una tasa pactada no depende de la
 * política; una tomada de la política queda obsoleta si esta cambió.
 * Los borradores sin `source` (anteriores a la tasa variable) son de política.
 */
export function isDraftRateCurrent(
  draft: { monthlyRate: number | null; rateSource?: CreditRateSource | null },
  policyMonthlyRate: number,
): boolean {
  if (draft.monthlyRate === null || !isValidMonthlyRate(draft.monthlyRate)) return false;
  if (draft.rateSource === "agreed") return true;
  return Math.abs(policyMonthlyRate - draft.monthlyRate) <= 1e-9;
}
