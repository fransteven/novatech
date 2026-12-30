import { describe, it, expect, vi } from "vitest";
import { loans, loanSchedule } from "@/db/schema";

const inserted = new Map<unknown, unknown>();

/** Devuelve filas distintas por consulta: préstamo existente, cuenta, saldo de caja. */
const selectResults = [
  [],
  [{ id: "acc", name: "Cuenta de prueba", openingBalance: "5000000" }],
  [{ totalIn: "0", totalOut: "0" }],
];

const tx = {
  select: () => {
    const rows = selectResults.shift() ?? [];
    const where = Object.assign(Promise.resolve(rows), { limit: async () => rows });
    return { from: () => ({ where: () => where }) };
  },
  insert: (table: unknown) => ({
    values: (values: unknown) => {
      inserted.set(table, values);
      return Object.assign(Promise.resolve(), { returning: async () => [{ id: "loan-1" }] });
    },
  }),
};

vi.mock("@/db", () => ({
  db: { transaction: (fn: (t: typeof tx) => unknown) => fn(tx) },
}));

const { createLoan } = await import("../loan-service");

describe("createLoan — fechas del cronograma", () => {
  it("la primera cuota guardada vence en la fecha pactada (antes quedaba un mes después)", async () => {
    await createLoan({
      customerId: "11111111-1111-4111-8111-111111111111",
      principalAmount: 690_000,
      termMonths: 3,
      interestRate: 0.05,
      accountId: "22222222-2222-4222-8222-222222222222",
      paymentMethod: "transfer",
      firstDueDate: new Date("2027-01-21T12:00:00-05:00"),
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
    });

    const rows = inserted.get(loanSchedule) as Array<{ dueDate: Date }>;
    expect(rows.map((r) => r.dueDate.toISOString().slice(0, 10))).toEqual([
      "2027-01-21",
      "2027-02-21",
      "2027-03-21",
    ]);
    const header = inserted.get(loans) as { expiresAt: Date };
    expect(header.expiresAt).toEqual(rows[2].dueDate);
  });
});
