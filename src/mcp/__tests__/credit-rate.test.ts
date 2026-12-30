import { describe, it, expect, vi } from "vitest";

vi.mock("@/services/policy-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/policy-service")>()),
  getCreditPolicies: async () => ({
    monthlyRate: 0.05,
    defaultTermMonths: 6,
    maxTermMonths: 60,
    expiresInDays: 30,
  }),
}));

const { getRegisteredTools } = await import("@/mcp/registry");
const { ensureAllMcpToolsRegistered } = await import("@/mcp/server");
const { describeCreditRate } = await import("@/services/agent-sales-service");
const { resolveCreditRate } = await import("@/lib/credit/rate");

ensureAllMcpToolsRegistered();
const tool = (name: string) => getRegisteredTools().find((t) => t.name === name)!;

const simulate = async (extra: Record<string, unknown>) => {
  const t = tool("simulate_credit");
  const args = t.inputSchema.parse({
    priceCOP: 4_000_000,
    downPaymentCOP: 2_000_000,
    termMonths: 6,
    ...extra,
  });
  const res = await t.handler(args, {} as never);
  return res.data as { monthlyRate: number; installmentCOP: number };
};

describe("R-CRE-02 — tasa variable en las tools MCP", () => {
  it("simulate_credit usa la tasa pactada y, si se omite, la de política", async () => {
    expect(await simulate({ requestedMonthlyRate: 0.06 })).toMatchObject({
      monthlyRate: 0.06,
      installmentCOP: 406_725,
    });
    expect((await simulate({})).monthlyRate).toBe(0.05);
  });

  it("simulate_credit rechaza el 3% exacto", async () => {
    await expect(simulate({ requestedMonthlyRate: 0.03 })).rejects.toThrow(/mayor al 3%/);
  });

  it("los borradores de crédito conservan requestedMonthlyRate (Zod no la descarta)", () => {
    const layaway = tool("prepare_layaway").inputSchema.parse({
      type: "credito",
      items: [{ quantity: 1, unitPriceCOP: 4_000_000 }],
      initialDepositCOP: 2_000_000,
      requestedMonthlyRate: 0.06,
    });
    const purchase = tool("prepare_purchase_and_sell").inputSchema.parse({
      mode: "credito",
      lines: [{ productId: "p-1", quantity: 1, unitCostCOP: 3_400_000 }],
      requestedMonthlyRate: 0.06,
    });
    expect(layaway).toMatchObject({ requestedMonthlyRate: 0.06 });
    expect(purchase).toMatchObject({ requestedMonthlyRate: 0.06 });
  });

  it("pide confirmación solo si la tasa difiere de la sugerida y falla bajo el piso", () => {
    const agreed = describeCreditRate(resolveCreditRate(0.06, 0.05), 0.05);
    expect(agreed.check.result).toBe("pass");
    expect(agreed.confirmationReason).toMatch(/6%.*5%/);
    expect(describeCreditRate(resolveCreditRate(undefined, 0.05), 0.05).confirmationReason).toBeNull();
    expect(describeCreditRate(resolveCreditRate(0.03, 0.05), 0.05).check.result).toBe("fail");
  });
});
