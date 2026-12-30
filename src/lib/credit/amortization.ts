/**
 * amortization.ts — Sistema francés / cuota fija sobre saldo insoluto.
 * Fórmula: cuota = P · i / (1 − (1+i)^−n)
 * Todo dinero pasa por money.ts (Decimal.js, redondeo HALF_UP COP entero).
 */

import { money, roundCOP, sub, mul, add } from "@/lib/money";
import Decimal from "decimal.js";

export interface ScheduleEntry {
  number: number;
  dueDate: Date;
  principal: number;
  interest: number;
  totalAmount: number;
  remainingBalance: number;
  status: "pendiente" | "pagada" | "vencida";
  paidAt: Date | null;
  // Acumulado de abonos parciales aplicados a esta cuota (ver applyAbonoCuota)
  paidAmount: number;
}

/**
 * Ancla del calendario, exactamente una de las dos:
 * - `startDate`: fecha de entrega/desembolso → la cuota k vence k meses después.
 * - `firstDueDate`: vencimiento pactado de la cuota 1 → la cuota k vence k−1 meses después.
 * Pasar la primera cuota como `startDate` corre todo el cronograma un mes.
 */
export type ScheduleAnchor =
  | { startDate: Date; firstDueDate?: never }
  | { firstDueDate: Date; startDate?: never };

export type GenerateScheduleParams = {
  principal: number;
  monthlyRate: number;
  termMonths: number;
} & ScheduleAnchor;

/** Colombia no tiene horario de verano: UTC−5 fijo. */
const BOGOTA_OFFSET_MS = 5 * 3_600_000;

/**
 * date + k meses en calendario de Bogotá, conservando la hora. Si el mes destino
 * no tiene ese día usa su último día (30 dic + 2 meses = 28 feb, no 2 mar).
 */
export function addMonthsBogota(date: Date, months: number): Date {
  const local = new Date(date.getTime() - BOGOTA_OFFSET_MS);
  const day = local.getUTCDate();
  local.setUTCDate(1);
  local.setUTCMonth(local.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0),
  ).getUTCDate();
  local.setUTCDate(Math.min(day, lastDay));
  return new Date(local.getTime() + BOGOTA_OFFSET_MS);
}

/**
 * Genera la tabla de amortización francesa completa.
 * La última cuota absorbe el centavo residual para que saldo cierre en 0.
 */
export function generateSchedule({
  principal,
  monthlyRate,
  termMonths,
  startDate,
  firstDueDate,
}: GenerateScheduleParams): ScheduleEntry[] {
  if (termMonths < 1) throw new Error("El plazo debe ser al menos 1 mes");
  if (principal <= 0) throw new Error("El capital debe ser positivo");
  if (monthlyRate <= 0) throw new Error("La tasa debe ser positiva");

  const P = money(principal);
  const i = money(monthlyRate);
  const n = termMonths;

  // cuota = P · i / (1 − (1+i)^−n)
  const onePlusI = add(1, i); // (1+i)
  const denom = sub(1, money(1).dividedBy(onePlusI.pow(n))); // 1 − (1+i)^−n
  const rawInstallment = P.times(i).dividedBy(denom);
  const installment = roundCOP(rawInstallment);

  const schedule: ScheduleEntry[] = [];
  let balance = new Decimal(principal);

  for (let k = 1; k <= n; k++) {
    const isLast = k === n;

    // Interés sobre saldo vigente
    const interestDec = roundCOP(balance.times(i));

    let capitalDec: Decimal;
    let totalDec: Decimal;

    if (isLast) {
      // La última cuota paga exactamente el saldo restante + su interés
      capitalDec = balance;
      totalDec = add(capitalDec, interestDec);
    } else {
      capitalDec = roundCOP(sub(installment, interestDec));
      totalDec = installment;
    }

    const newBalance = roundCOP(sub(balance, capitalDec));

    const dueDate = firstDueDate
      ? addMonthsBogota(firstDueDate, k - 1)
      : addMonthsBogota(startDate, k);

    schedule.push({
      number: k,
      dueDate,
      principal: capitalDec.toNumber(),
      interest: interestDec.toNumber(),
      totalAmount: totalDec.toNumber(),
      remainingBalance: isLast ? 0 : newBalance.toNumber(),
      status: "pendiente",
      paidAt: null,
      paidAmount: 0,
    });

    balance = isLast ? new Decimal(0) : newBalance;
  }

  return schedule;
}

export interface FixedInstallmentParams {
  principal: number;
  monthlyRate: number;
  /** Cuota fija que se conserva (abono a capital con reducción de plazo). */
  installment: number;
  /** Tope de cuotas; si la cuota no amortiza el saldo dentro de él, lanza error. */
  maxTerm: number;
}

/**
 * Cronograma con una cuota fija dada: todas las cuotas valen `installment`
 * excepto la última, que paga el saldo restante + su interés (≤ `installment`).
 * Devuelve cuotas numeradas 1..n sin fechas definitivas (las asigna quien llama).
 */
export function generateFixedInstallmentSchedule({
  principal,
  monthlyRate,
  installment,
  maxTerm,
}: FixedInstallmentParams): ScheduleEntry[] {
  if (principal <= 0) throw new Error("El capital debe ser positivo");
  if (monthlyRate <= 0) throw new Error("La tasa debe ser positiva");

  const i = money(monthlyRate);
  const C = money(installment);
  const schedule: ScheduleEntry[] = [];
  let balance = money(principal);

  for (let k = 1; balance.gt(0); k++) {
    if (k > maxTerm) {
      throw new Error("La cuota actual no alcanza a pagar el saldo dentro del plazo pactado");
    }
    const interestDec = roundCOP(balance.times(i));
    const isLast = add(balance, interestDec).lte(C);
    const capitalDec = isLast ? balance : roundCOP(sub(C, interestDec));
    if (capitalDec.lte(0)) {
      throw new Error("La cuota actual no cubre el interés del saldo");
    }
    const newBalance = isLast ? new Decimal(0) : roundCOP(sub(balance, capitalDec));

    schedule.push({
      number: k,
      dueDate: new Date(0),
      principal: capitalDec.toNumber(),
      interest: interestDec.toNumber(),
      totalAmount: add(capitalDec, interestDec).toNumber(),
      remainingBalance: newBalance.toNumber(),
      status: "pendiente",
      paidAt: null,
      paidAmount: 0,
    });
    balance = newBalance;
  }

  return schedule;
}
