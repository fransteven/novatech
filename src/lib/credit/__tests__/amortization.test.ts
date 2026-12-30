import { describe, it, expect } from "vitest";
import { addMonthsBogota, generateSchedule } from "../amortization";
import { money, roundCOP } from "@/lib/money";

describe("generateSchedule — sistema francés / cuota fija", () => {
  const BASE_DATE = new Date("2026-02-01");

  describe("caso básico: 1.000.000 COP, 5% mensual, 12 meses", () => {
    const schedule = generateSchedule({
      principal: 1_000_000,
      monthlyRate: 0.05,
      termMonths: 12,
      startDate: BASE_DATE,
    });

    it("genera exactamente 12 cuotas", () => {
      expect(schedule).toHaveLength(12);
    });

    it("todas las cuotas tienen número correlativo 1..n", () => {
      schedule.forEach((c, i) => expect(c.number).toBe(i + 1));
    });

    it("todas las cuotas tienen el mismo totalAmount (cuota fija)", () => {
      const first = schedule[0].totalAmount;
      // La última puede diferir por ajuste de redondeo; el resto debe ser igual
      schedule.slice(0, -1).forEach((c) => {
        expect(c.totalAmount).toBe(first);
      });
    });

    it("la suma de los capitales es igual al principal", () => {
      const sumCapital = schedule.reduce(
        (acc, c) => acc + c.principal,
        0
      );
      // Tolerancia de 1 peso por redondeo
      expect(Math.abs(sumCapital - 1_000_000)).toBeLessThanOrEqual(1);
    });

    it("el saldo restante de la última cuota es 0", () => {
      const last = schedule[schedule.length - 1];
      expect(last.remainingBalance).toBe(0);
    });

    it("el saldo restante disminuye cuota a cuota", () => {
      for (let i = 1; i < schedule.length; i++) {
        expect(schedule[i].remainingBalance).toBeLessThan(
          schedule[i - 1].remainingBalance
        );
      }
    });

    it("cada cuota: capital + interés = totalAmount", () => {
      schedule.forEach((c) => {
        expect(c.principal + c.interest).toBe(c.totalAmount);
      });
    });

    it("cuota 1: interés = principal × tasa, redondeado a entero", () => {
      const expectedInterest = roundCOP(
        money(1_000_000).times(0.05)
      ).toNumber();
      expect(schedule[0].interest).toBe(expectedInterest);
    });

    it("todas las cuotas tienen estado 'pendiente'", () => {
      schedule.forEach((c) => expect(c.status).toBe("pendiente"));
    });

    it("dueDate de cuota 1 es 1 mes después de startDate", () => {
      const due = schedule[0].dueDate;
      expect(due.getUTCFullYear()).toBe(2026);
      expect(due.getUTCMonth()).toBe(2); // Marzo = índice 2
      expect(due.getUTCDate()).toBe(1);
    });
  });

  describe("caso n=1 (una cuota)", () => {
    const schedule = generateSchedule({
      principal: 500_000,
      monthlyRate: 0.05,
      termMonths: 1,
      startDate: BASE_DATE,
    });

    it("genera 1 cuota", () => {
      expect(schedule).toHaveLength(1);
    });

    it("totalAmount = principal + interés de un mes", () => {
      const expectedInterest = roundCOP(money(500_000).times(0.05)).toNumber();
      expect(schedule[0].totalAmount).toBe(500_000 + expectedInterest);
    });

    it("saldo restante = 0 tras la cuota", () => {
      expect(schedule[0].remainingBalance).toBe(0);
    });
  });

  describe("sin descuadre de centavos para monto 1.234.567 COP, 3 meses", () => {
    const schedule = generateSchedule({
      principal: 1_234_567,
      monthlyRate: 0.05,
      termMonths: 3,
      startDate: BASE_DATE,
    });

    it("suma de capitales = 1.234.567 (tolerancia 1 peso)", () => {
      const sum = schedule.reduce((a, c) => a + c.principal, 0);
      expect(Math.abs(sum - 1_234_567)).toBeLessThanOrEqual(1);
    });

    it("saldo final = 0", () => {
      expect(schedule[schedule.length - 1].remainingBalance).toBe(0);
    });
  });

  describe("tasa configurable — misma tasa no queda fija en 5%", () => {
    const params = {
      principal: 1_000_000,
      termMonths: 6,
      startDate: BASE_DATE,
    };

    it("una tasa mensual mayor produce una cuota fija mayor", () => {
      const low = generateSchedule({ ...params, monthlyRate: 0.03 });
      const high = generateSchedule({ ...params, monthlyRate: 0.05 });
      expect(high[0].totalAmount).toBeGreaterThan(low[0].totalAmount);
    });

    it("el interés de la cuota 1 refleja la tasa recibida, no un valor fijo", () => {
      const rate = 0.03;
      const schedule = generateSchedule({ ...params, monthlyRate: rate });
      const expectedInterest = roundCOP(money(1_000_000).times(rate)).toNumber();
      expect(schedule[0].interest).toBe(expectedInterest);
    });

    it("lanza error si la tasa es 0 o negativa", () => {
      expect(() =>
        generateSchedule({ ...params, monthlyRate: 0 })
      ).toThrow();
    });
  });
});

describe("addMonthsBogota", () => {
  const add = (iso: string, k: number) => addMonthsBogota(new Date(iso), k).toISOString();

  it("usa el último día si el mes destino es más corto", () => {
    expect(add("2026-12-30T17:00:00Z", 2)).toBe("2027-02-28T17:00:00.000Z");
    expect(add("2027-01-31T17:00:00Z", 1)).toBe("2027-02-28T17:00:00.000Z");
    expect(add("2027-01-31T17:00:00Z", 3)).toBe("2027-04-30T17:00:00.000Z");
    expect(add("2027-12-31T17:00:00Z", 2)).toBe("2028-02-29T17:00:00.000Z"); // bisiesto
  });

  it("cuenta el día en Bogotá aunque en UTC ya sea el siguiente", () => {
    // 29-sep 8:34 p. m. en Bogotá → 28-feb 8:34 p. m. en Bogotá
    expect(add("2026-09-30T01:34:00Z", 5)).toBe("2027-03-01T01:34:00.000Z");
  });

  it("no acumula el recorte: después de febrero vuelve al día original", () => {
    const due = generateSchedule({
      principal: 2_000_000,
      monthlyRate: 0.06,
      termMonths: 6,
      startDate: new Date("2026-12-30T17:00:00Z"),
    }).map((e) => e.dueDate.toISOString().slice(0, 10));
    expect(due).toEqual([
      "2027-01-30", "2027-02-28", "2027-03-30", "2027-04-30", "2027-05-30", "2027-06-30",
    ]);
  });
});

describe("generateSchedule con firstDueDate (préstamos)", () => {
  it("la cuota 1 vence en la fecha pactada, no un mes después", () => {
    const schedule = generateSchedule({
      principal: 690_000,
      monthlyRate: 0.05,
      termMonths: 3,
      firstDueDate: new Date("2027-01-21T12:00:00-05:00"),
    });
    expect(schedule.map((e) => e.dueDate.toISOString().slice(0, 10))).toEqual([
      "2027-01-21", "2027-02-21", "2027-03-21",
    ]);
    expect(schedule.map((e) => e.totalAmount)).toEqual([253_374, 253_374, 253_373]);
  });
});
