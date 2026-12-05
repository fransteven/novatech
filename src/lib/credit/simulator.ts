import Decimal from "decimal.js";
import { generateSchedule, type ScheduleEntry } from "./amortization";
import { money, roundCOP } from "@/lib/money";

export interface SimulateCreditInput {
  priceCOP: number;
  downPaymentCOP: number;
  termMonths?: number;
  targetInstallmentCOP?: number;
  monthlyRate?: number;
  defaultTermMonths?: number;
  maxTermMonths?: number;
  startDate?: Date;
  /** Si se conoce el costo de la unidad, alerta si priceCOP < unitCostCOP (R-VEN-01). */
  unitCostCOP?: number;
}

export interface CreditSimulationResult {
  priceCOP: number;
  downPaymentCOP: number;
  principalCOP: number;
  monthlyRate: number;
  termMonths: number;
  termSuggestedFromTarget: boolean;
  targetInstallmentCOP: number | null;
  installmentCOP: number;
  lastInstallmentCOP: number;
  totalInstallmentsCOP: number;
  totalInterestCOP: number;
  totalPayableCOP: number;
  belowCostWarning: string | null;
  warnings: string[];
  schedule: ScheduleEntry[];
}

/**
 * Calcula el plazo mínimo (meses enteros, redondeado hacia arriba) necesario
 * para lograr una cuota fija <= targetInstallmentCOP bajo sistema francés:
 *   n = -ln(1 - P * i / C) / ln(1 + i)
 */
export function suggestTermForTargetInstallment(params: {
  principalCOP: number;
  monthlyRate: number;
  targetInstallmentCOP: number;
  maxTermMonths?: number;
}): {
  termMonths: number;
  minMonthlyInterestCOP: number;
  exceedsMaxTerm: boolean;
} {
  const { principalCOP, monthlyRate, targetInstallmentCOP, maxTermMonths = 60 } = params;

  if (principalCOP <= 0) {
    throw new Error("El capital a financiar debe ser mayor a cero");
  }
  if (monthlyRate <= 0) {
    throw new Error("La tasa mensual debe ser mayor a cero");
  }
  if (targetInstallmentCOP <= 0) {
    throw new Error("La cuota objetivo debe ser mayor a cero");
  }

  const P = money(principalCOP);
  const i = money(monthlyRate);
  const C = money(targetInstallmentCOP);
  const minInterest = P.times(i);
  const minMonthlyInterestCOP = roundCOP(minInterest).toNumber();

  // Si la cuota objetivo es <= interés del primer mes, el crédito nunca amortiza.
  if (C.lte(minInterest)) {
    throw new Error(
      `La cuota objetivo ($${Math.round(targetInstallmentCOP).toLocaleString("es-CO")}) debe ser mayor al interés mensual mínimo ($${minMonthlyInterestCOP.toLocaleString("es-CO")}) para poder amortizar el capital`,
    );
  }

  // ratio = 1 - (P * i) / C  ∈ (0, 1)
  const ratio = new Decimal(1).minus(minInterest.dividedBy(C));
  const rawN = ratio.ln().negated().dividedBy(new Decimal(1).plus(i).ln());
  const computedTerm = Math.max(1, Math.ceil(rawN.toNumber()));
  const exceedsMaxTerm = computedTerm > maxTermMonths;

  return {
    termMonths: exceedsMaxTerm ? maxTermMonths : computedTerm,
    minMonthlyInterestCOP,
    exceedsMaxTerm,
  };
}

/**
 * Capital que se financia con una cuota fija pactada (valor presente, sistema francés):
 *   P = C · (1 − (1+i)^−n) / i
 * Uso típico: "6 cuotas de $530.000 al 5%" → precio de venta = cuota inicial + P.
 * `generateSchedule(P)` reproduce la cuota pactada (la última absorbe el residuo).
 */
export function principalForInstallment(params: {
  installmentCOP: number;
  monthlyRate: number;
  termMonths: number;
}): number {
  const { installmentCOP, monthlyRate, termMonths } = params;
  if (installmentCOP <= 0) throw new Error("La cuota pactada debe ser mayor a cero");
  if (monthlyRate <= 0) throw new Error("La tasa mensual debe ser mayor a cero");
  if (!Number.isInteger(termMonths) || termMonths < 1) {
    throw new Error("El plazo debe ser un número entero de meses mayor o igual a 1");
  }
  const i = money(monthlyRate);
  const factor = new Decimal(1).minus(new Decimal(1).plus(i).pow(-termMonths));
  return roundCOP(money(installmentCOP).times(factor).dividedBy(i)).toNumber();
}

/**
 * Simulador oficial de créditos (R-CRE-01 a R-CRE-05).
 * Reusa `generateSchedule` (sistema francés, redondeo HALF_UP en COP enteros).
 */
export function simulateCredit(input: SimulateCreditInput): CreditSimulationResult {
  const monthlyRate = input.monthlyRate ?? 0.05;
  const defaultTermMonths = input.defaultTermMonths ?? 6;
  const maxTermMonths = input.maxTermMonths ?? 60;
  const startDate = input.startDate ?? new Date();

  const priceCOP = roundCOP(input.priceCOP).toNumber();
  const downPaymentCOP = roundCOP(input.downPaymentCOP).toNumber();

  if (priceCOP <= 0) {
    throw new Error("El precio de venta debe ser mayor a cero");
  }
  if (downPaymentCOP < 0) {
    throw new Error("La cuota inicial no puede ser negativa");
  }
  if (downPaymentCOP >= priceCOP) {
    throw new Error("La cuota inicial debe ser menor al precio de venta (R-CRE-05)");
  }

  const principalCOP = priceCOP - downPaymentCOP;
  const warnings: string[] = [];

  let termMonths: number;
  let termSuggestedFromTarget = false;

  if (input.termMonths !== undefined) {
    termMonths = Math.round(input.termMonths);
    if (termMonths < 1 || termMonths > maxTermMonths) {
      throw new Error(`El plazo debe estar entre 1 y ${maxTermMonths} meses (R-CRE-04)`);
    }
  } else if (input.targetInstallmentCOP !== undefined) {
    const suggestion = suggestTermForTargetInstallment({
      principalCOP,
      monthlyRate,
      targetInstallmentCOP: input.targetInstallmentCOP,
      maxTermMonths,
    });
    termMonths = suggestion.termMonths;
    termSuggestedFromTarget = true;
    if (suggestion.exceedsMaxTerm) {
      warnings.push(
        `La cuota objetivo requiere más de ${maxTermMonths} meses; se limitó al plazo máximo de ${maxTermMonths} meses.`,
      );
    }
  } else {
    termMonths = defaultTermMonths;
  }

  const schedule = generateSchedule({
    principal: principalCOP,
    monthlyRate,
    termMonths,
    startDate,
  });

  const installmentCOP = schedule[0].totalAmount;
  const lastInstallmentCOP = schedule[schedule.length - 1].totalAmount;
  const totalInstallmentsCOP = schedule.reduce((acc, s) => acc + s.totalAmount, 0);
  const totalInterestCOP = schedule.reduce((acc, s) => acc + s.interest, 0);
  const totalPayableCOP = downPaymentCOP + totalInstallmentsCOP;

  let belowCostWarning: string | null = null;
  if (
    typeof input.unitCostCOP === "number" &&
    Number.isFinite(input.unitCostCOP) &&
    priceCOP < input.unitCostCOP
  ) {
    belowCostWarning = `Precio de venta ($${priceCOP.toLocaleString("es-CO")}) está por debajo del costo ($${Math.round(input.unitCostCOP).toLocaleString("es-CO")}) — viola R-VEN-01.`;
    warnings.push(belowCostWarning);
  }

  return {
    priceCOP,
    downPaymentCOP,
    principalCOP,
    monthlyRate,
    termMonths,
    termSuggestedFromTarget,
    targetInstallmentCOP:
      input.targetInstallmentCOP !== undefined
        ? roundCOP(input.targetInstallmentCOP).toNumber()
        : null,
    installmentCOP,
    lastInstallmentCOP,
    totalInstallmentsCOP,
    totalInterestCOP,
    totalPayableCOP,
    belowCostWarning,
    warnings,
    schedule,
  };
}
