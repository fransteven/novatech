import { describe, it, expect } from "vitest";
import {
  principalForInstallment,
  simulateCredit,
  suggestTermForTargetInstallment,
} from "../simulator";

describe("credit simulator (Stage 1)", () => {
  it("matches the exact reference example ($4M price, $1M down payment, 6m, 5%)", () => {
    const result = simulateCredit({
      priceCOP: 4_000_000,
      downPaymentCOP: 1_000_000,
      termMonths: 6,
      monthlyRate: 0.05,
      startDate: new Date("2026-12-01T12:00:00Z"),
    });

    expect(result.principalCOP).toBe(3_000_000);
    expect(result.termMonths).toBe(6);
    expect(result.termSuggestedFromTarget).toBe(false);
    expect(result.installmentCOP).toBe(591_052);
    expect(result.totalInstallmentsCOP).toBe(3_546_314);
    expect(result.totalInterestCOP).toBe(546_314);
    expect(result.totalPayableCOP).toBe(4_546_314);
    expect(result.schedule).toHaveLength(6);
    expect(result.schedule[5].remainingBalance).toBe(0);
    expect(result.belowCostWarning).toBeNull();
  });

  it("computes the inverse term when targetInstallmentCOP is provided", () => {
    // For P = 3_000_000, i = 0.05, 6m installment is 591_052 -> target 600_000 should suggest 6m
    const suggestion = suggestTermForTargetInstallment({
      principalCOP: 3_000_000,
      monthlyRate: 0.05,
      targetInstallmentCOP: 600_000,
    });
    expect(suggestion.termMonths).toBe(6);
    expect(suggestion.exceedsMaxTerm).toBe(false);

    // Target 591_000 (just below 591_052.40) needs 7 months
    const sim = simulateCredit({
      priceCOP: 4_000_000,
      downPaymentCOP: 1_000_000,
      targetInstallmentCOP: 591_000,
      monthlyRate: 0.05,
    });
    expect(sim.termSuggestedFromTarget).toBe(true);
    expect(sim.termMonths).toBe(7);
    expect(sim.installmentCOP).toBeLessThanOrEqual(591_000);
  });

  it("rejects targetInstallmentCOP that does not cover monthly interest", () => {
    // 3_000_000 * 0.05 = 150_000 minimum interest
    expect(() =>
      suggestTermForTargetInstallment({
        principalCOP: 3_000_000,
        monthlyRate: 0.05,
        targetInstallmentCOP: 150_000,
      }),
    ).toThrow(/interés mensual mínimo/i);
  });

  it("warns when price is below unit cost (R-VEN-01)", () => {
    const sim = simulateCredit({
      priceCOP: 3_500_000,
      downPaymentCOP: 500_000,
      termMonths: 6,
      unitCostCOP: 3_800_000,
    });

    expect(sim.belowCostWarning).toContain("R-VEN-01");
    expect(sim.warnings.length).toBeGreaterThan(0);
  });

  it("rejects down payment >= price (R-CRE-05) and out-of-range terms (R-CRE-04)", () => {
    expect(() =>
      simulateCredit({ priceCOP: 2_000_000, downPaymentCOP: 2_000_000, termMonths: 6 }),
    ).toThrow(/R-CRE-05/);

    expect(() =>
      simulateCredit({ priceCOP: 2_000_000, downPaymentCOP: 0, termMonths: 61 }),
    ).toThrow(/R-CRE-04/);
  });

  it("derives the financed principal from an agreed installment (cuota pactada)", () => {
    // Casos reales: 6 × $530.000 y 5 × $460.000 al 5% mensual.
    expect(
      principalForInstallment({ installmentCOP: 530_000, monthlyRate: 0.05, termMonths: 6 }),
    ).toBe(2_690_117);
    expect(
      principalForInstallment({ installmentCOP: 460_000, monthlyRate: 0.05, termMonths: 5 }),
    ).toBe(1_991_559);

    // El cronograma resultante reproduce la cuota pactada.
    const sim = simulateCredit({
      priceCOP: 2_000_000 + 1_991_559,
      downPaymentCOP: 2_000_000,
      termMonths: 5,
      monthlyRate: 0.05,
    });
    expect(sim.installmentCOP).toBe(460_000);
    expect(Math.abs(sim.lastInstallmentCOP - 460_000)).toBeLessThanOrEqual(1);
  });

  it("rejects invalid agreed-installment inputs", () => {
    expect(() =>
      principalForInstallment({ installmentCOP: 0, monthlyRate: 0.05, termMonths: 6 }),
    ).toThrow();
    expect(() =>
      principalForInstallment({ installmentCOP: 500_000, monthlyRate: 0.05, termMonths: 0 }),
    ).toThrow();
  });
});
