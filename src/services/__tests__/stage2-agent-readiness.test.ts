import { describe, it, expect } from "vitest";
import { applyCuota, applyAbonoCuota } from "@/lib/credit/payments";
import { generateSchedule } from "@/lib/credit/amortization";
import { scoreCustomerCandidate } from "@/services/customer-service";
import {
  classifyReceivableDate,
  buildReceivablesBoardFromItems,
} from "@/services/receivables-service";
import { resolveOccurredAt } from "@/services/service-context";
import { paymentMethodSchema } from "@/constants/payment-methods";
import { addLayawayPaymentSchema } from "@/lib/validators/layaway-validator";
import { createExpenseSchema } from "@/lib/validators/expense-validator";
import { registerLoanPaymentSchema } from "@/lib/validators/loan-validator";

describe("Stage 2 — agent-ready services & search", () => {
  it("stamps retroactive paidAt on applyCuota and applyAbonoCuota", () => {
    const start = new Date("2026-10-01T15:00:00Z");
    const retroactive = new Date("2026-11-03T18:00:00Z");
    const sched = generateSchedule({
      principal: 3_000_000,
      monthlyRate: 0.05,
      termMonths: 6,
      startDate: start,
    });

    const full = applyCuota(sched, 1, retroactive);
    expect(full.schedule[0].status).toBe("pagada");
    expect(full.schedule[0].paidAt).toEqual(retroactive);

    const partial = applyAbonoCuota(full.schedule, 2, 200_000, retroactive);
    expect(partial.fullyPaid).toBe(false);
    expect(partial.schedule[1].paidAt).toBeNull();

    const finish = applyAbonoCuota(
      partial.schedule,
      2,
      partial.schedule[1].totalAmount - 200_000,
      retroactive,
    );
    expect(finish.fullyPaid).toBe(true);
    expect(finish.schedule[1].paidAt).toEqual(retroactive);
  });

  it("matches customers across tokens, accents, document and phone digits", () => {
    const lina = {
      name: "Lina María Paz Gómez",
      documentId: "1020304050",
      phone: "+57 300 456-7890",
    };
    const other = {
      name: "Carlos Andrés Pérez",
      documentId: "9988776655",
      phone: "3112223344",
    };

    expect(scoreCustomerCandidate(lina, "Lina Paz")).toBeGreaterThan(70);
    expect(scoreCustomerCandidate(lina, "lina maria")).toBeGreaterThan(70);
    expect(scoreCustomerCandidate(lina, "3004567890")).toBeGreaterThan(90);
    expect(scoreCustomerCandidate(lina, "1020304050")).toBe(100);
    expect(scoreCustomerCandidate(other, "Lina Paz")).toBe(0);
  });

  it("classifies receivables in America/Bogota calendar days and computes totals", () => {
    // 2026-12-03 21:00 Bogotá = 2026-12-04 02:00 UTC
    const refDate = new Date("2026-12-04T02:00:00Z");
    const dueSameBogotaDay = new Date("2026-12-03T15:00:00Z");
    const dueYesterday = new Date("2026-12-02T15:00:00Z");
    const dueIn2Days = new Date("2026-12-05T15:00:00Z");

    expect(classifyReceivableDate(dueSameBogotaDay, refDate).bucket).toBe("hoy");
    const mora = classifyReceivableDate(dueYesterday, refDate);
    expect(mora.bucket).toBe("mora");
    expect(mora.diasMora).toBe(1);
    expect(classifyReceivableDate(dueIn2Days, refDate).bucket).toBe("porVencer");

    const board = buildReceivablesBoardFromItems(
      [
        {
          sourceType: "credito",
          sourceId: "c1",
          customerId: "u1",
          customerName: "Lina Paz",
          customerDocument: "123",
          customerPhone: "300",
          scheduleNumber: 1,
          originalAmount: 591_052,
          paidAmount: 141_052,
          remainingAmount: 450_000,
          dueDate: dueSameBogotaDay,
          dueDateBogota: "2026-12-03",
          diasMora: 0,
          daysToDue: 0,
          bucket: "hoy",
        },
      ],
      refDate,
    );
    expect(board.dateKey).toBe("2026-12-03");
    expect(board.totals.hoyCOP).toBe(450_000);
  });

  it("supports 'wallet' payment method consistently across validators", () => {
    expect(paymentMethodSchema.parse("wallet")).toBe("wallet");

    const uuid = "11111111-1111-4111-8111-111111111111";
    expect(
      addLayawayPaymentSchema.safeParse({
        layawayId: uuid,
        amount: 100_000,
        paymentMethod: "wallet",
        accountId: uuid,
      }).success,
    ).toBe(true);

    expect(
      createExpenseSchema.safeParse({
        amount: 50_000,
        description: "Domicilio",
        categoryId: uuid,
        paymentMethod: "wallet",
      }).success,
    ).toBe(true);

    expect(
      registerLoanPaymentSchema.safeParse({
        loanId: uuid,
        type: "cuota",
        amount: 200_000,
        scheduleNumber: 1,
        paymentMethod: "wallet",
        accountId: uuid,
        idempotencyKey: uuid,
      }).success,
    ).toBe(true);
  });

  it("resolves occurredAt precedence: explicit -> ctx -> now", () => {
    const explicit = new Date("2026-12-01T12:00:00Z");
    const fromCtx = new Date("2026-12-02T12:00:00Z");
    expect(resolveOccurredAt(explicit, { occurredAt: fromCtx })).toEqual(explicit);
    expect(resolveOccurredAt(undefined, { occurredAt: fromCtx })).toEqual(fromCtx);
    expect(resolveOccurredAt(undefined, undefined)).toBeInstanceOf(Date);
  });
});
