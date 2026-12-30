import { describe, it, expect } from "vitest";
import { generateSchedule } from "../amortization";
import { isDraftRateCurrent, isValidMonthlyRate, resolveCreditRate } from "../rate";

describe("isValidMonthlyRate — piso exclusivo del 3%", () => {
  it.each([0.0301, 0.04, 0.05, 0.06, 0.12, 1])("acepta %s", (rate) => {
    expect(isValidMonthlyRate(rate)).toBe(true);
  });

  // 0.03001 se guardaría como 0.0300 en numeric(5,4); 6 es "6%" sin convertir a fracción.
  it.each([0, -0.05, 0.02, 0.03, 0.03001, 6, NaN, Infinity])("rechaza %s", (rate) => {
    expect(isValidMonthlyRate(rate)).toBe(false);
  });
});

describe("resolveCreditRate", () => {
  it("usa la sugerida por política si el socio no pactó otra", () => {
    expect(resolveCreditRate(undefined, 0.05)).toEqual({
      monthlyRate: 0.05,
      source: "policy",
      valid: true,
    });
  });

  it("respeta la tasa pactada, incluso por encima del 5%", () => {
    expect(resolveCreditRate(0.06, 0.05)).toEqual({
      monthlyRate: 0.06,
      source: "agreed",
      valid: true,
    });
  });

  it("no reemplaza en silencio una tasa pactada inválida por la de política", () => {
    expect(resolveCreditRate(0.03, 0.05).valid).toBe(false);
    expect(resolveCreditRate(0, 0.05).valid).toBe(false);
  });
});

describe("isDraftRateCurrent", () => {
  it("una tasa pactada sobrevive a un cambio de política", () => {
    expect(isDraftRateCurrent({ monthlyRate: 0.06, rateSource: "agreed" }, 0.045)).toBe(true);
  });

  it("una tasa de política queda obsoleta si la política cambió", () => {
    expect(isDraftRateCurrent({ monthlyRate: 0.05, rateSource: "policy" }, 0.05)).toBe(true);
    expect(isDraftRateCurrent({ monthlyRate: 0.05, rateSource: "policy" }, 0.045)).toBe(false);
  });

  it("trata los borradores antiguos (sin rateSource) como de política", () => {
    expect(isDraftRateCurrent({ monthlyRate: 0.05 }, 0.045)).toBe(false);
  });

  it("rechaza borradores sin tasa o bajo el piso", () => {
    expect(isDraftRateCurrent({ monthlyRate: null, rateSource: "agreed" }, 0.05)).toBe(false);
    expect(isDraftRateCurrent({ monthlyRate: 0.03, rateSource: "agreed" }, 0.05)).toBe(false);
  });
});

it("saldo de $2.000.000 al 6% a 6 meses → cuotas de $406.725", () => {
  const schedule = generateSchedule({
    principal: 2_000_000,
    monthlyRate: 0.06,
    termMonths: 6,
    startDate: new Date("2026-12-15T17:00:00Z"),
  });
  expect(schedule.map((s) => s.totalAmount)).toEqual([
    406_725, 406_725, 406_725, 406_725, 406_725, 406_727,
  ]);
  expect(schedule.reduce((sum, s) => sum + s.principal, 0)).toBe(2_000_000);
});
