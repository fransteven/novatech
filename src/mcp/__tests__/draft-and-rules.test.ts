import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  computeTargetFingerprint,
  evaluateConfirmationEscalation,
  verifyModelExpectations,
} from "@/services/agent-draft-service";
import { checkToolRateLimit, getRegisteredTools } from "@/mcp/registry";
import { ensureAllMcpToolsRegistered } from "@/mcp/server";
import { buildAgentOpenApiSpec } from "@/mcp/openapi";
import { MCP_EVAL_SCENARIOS } from "@/mcp/evals/scenarios";
import { applyAbonoCapital } from "@/lib/credit/payments";
import { generateSchedule } from "@/lib/credit/amortization";
import { renderCollectionsDigestEmail } from "@/lib/email/templates/collections-digest";
import { BUSINESS_RULES_BY_ID } from "@/lib/business-rules/catalog";
import type { McpActor } from "@/mcp/actor";

const testActor: McpActor = {
  userId: "admin-1",
  name: "Frank",
  role: "admin",
  clientId: "client-test",
  clientName: "Vitest",
  permissions: ["read", "write"],
  authMethod: "api_key",
};

describe("Stage 5-8 — Draft double-verification, blocking rules, OpenAPI, evals & digest", () => {
  it("exposes all 19 MCP tools (9 read, 8 prepare, 2 draft) and emits valid OpenAPI 3.1", () => {
    ensureAllMcpToolsRegistered();
    const tools = getRegisteredTools();
    expect(tools).toHaveLength(19);

    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "cancel_draft",
      "commit_draft",
      "find_customers",
      "get_business_context",
      "get_collections_board",
      "get_financial_summary",
      "list_accounts",
      "match_payment",
      "prepare_cash_transfer",
      "prepare_expense",
      "prepare_incoming_payment",
      "prepare_layaway",
      "prepare_outgoing_payment",
      "prepare_purchase",
      "prepare_purchase_and_sell",
      "prepare_sale",
      "search_inventory",
      "search_transactions",
      "simulate_credit",
    ]);

    const spec = buildAgentOpenApiSpec("https://app.example.com");
    expect(spec.openapi).toBe("3.1.0");
    expect(Object.keys(spec.paths)).toHaveLength(19);
    expect(spec.paths["/api/agent/tools/prepare_purchase"]).toBeDefined();

    // Every tool schema still converts cleanly without $ref or anyOf
    for (const tool of tools) {
      const schemaStr = JSON.stringify(z.toJSONSchema(tool.inputSchema));
      expect(schemaStr).not.toContain('"$ref"');
      expect(schemaStr).not.toContain('"anyOf"');
    }
  });

  it("verifies model expectations and returns exact diffs on mismatch", () => {
    const draftExpected = {
      amountCOP: 450_000,
      counterpartyName: "Lina María Paz",
      accountName: "Nequi Juan Diego",
      occurredAt: "2026-12-03",
    };

    // Matching (with accent/partial tolerance on names)
    const ok = verifyModelExpectations(draftExpected, {
      amountCOP: 450_000,
      counterpartyName: "Lina Paz",
      accountName: "nequi juan diego",
      occurredAt: "2026-12-03",
    });
    expect(ok.ok).toBe(true);

    // Mismatched amount, date, counterparty and account
    const bad = verifyModelExpectations(draftExpected, {
      amountCOP: 460_000,
      counterpartyName: "Pedro Gómez",
      accountName: "Davivienda Frank",
      occurredAt: "2026-12-04",
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.diffs.map((d) => d.field)).toEqual([
        "amountCOP",
        "occurredAt",
        "counterpartyName",
        "accountName",
      ]);
    }
  });

  it("escalates confirmation on all §3.4 triggers", () => {
    const now = new Date("2026-12-04T15:00:00Z");

    // Normal operation -> no confirmation needed
    const normal = evaluateConfirmationEscalation({
      amountCOP: 450_000,
      occurredAt: new Date("2026-12-03T17:00:00Z"),
      now,
      confirmAboveCOP: 5_000_000,
      backdateDaysWithoutConfirm: 7,
      matchConfidence: 95,
    });
    expect(normal.requiresUserConfirmation).toBe(false);
    expect(normal.reasons).toEqual([]);

    // Trigger all escalation rules
    const escalated = evaluateConfirmationEscalation({
      amountCOP: 6_500_000,
      occurredAt: new Date("2026-11-15T17:00:00Z"),
      now,
      confirmAboveCOP: 5_000_000,
      backdateDaysWithoutConfirm: 7,
      matchConfidence: 60,
      createsNewEntity: ['proveedor "Juan"'],
      duplicateSuspectCount: 1,
    });
    expect(escalated.requiresUserConfirmation).toBe(true);
    expect(escalated.reasons.length).toBe(5);

    // Small amount < $1.000 (R-GEN-01)
    const tiny = evaluateConfirmationEscalation({
      amountCOP: 450,
      occurredAt: now,
      now,
      confirmAboveCOP: 5_000_000,
      backdateDaysWithoutConfirm: 7,
    });
    expect(tiny.requiresUserConfirmation).toBe(true);
    expect(tiny.reasons[0]).toContain("R-GEN-01");
  });

  it("computes deterministic target fingerprints independent of key order", () => {
    const fp1 = computeTargetFingerprint({ a: 1, b: { y: 2, x: 3 } });
    const fp2 = computeTargetFingerprint({ b: { x: 3, y: 2 }, a: 1 });
    const fp3 = computeTargetFingerprint({ a: 2, b: { x: 3, y: 2 } });
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  it("accepts used non-phone purchases without an iPhone checklist (R-COM-06 removed)", () => {
    expect(BUSINESS_RULES_BY_ID.has("R-COM-06")).toBe(false);

    ensureAllMcpToolsRegistered();
    const purchaseTool = getRegisteredTools().find((t) => t.name === "prepare_purchase");
    expect(purchaseTool).toBeDefined();
    const parsed = purchaseTool!.inputSchema.safeParse({
      providerName: "Masterplay",
      purchaseDate: "2026-12-04",
      lines: [
        {
          newProduct: {
            name: "PS4 Slim 1 TB + 1 control + FC 25",
            categoryName: "Consolas",
            isSerialized: true,
            suggestedPriceCOP: 850_000,
          },
          quantity: 1,
          unitCostCOP: 800_000,
          condition: "used",
          warrantyMonths: 6,
          useProvisionalSerials: true,
        },
      ],
      payments: [{ accountHint: "Lulo Bank Mireya", amountCOP: 800_000 }],
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts the purchase + credit flow in a single prepare_purchase_and_sell draft", () => {
    ensureAllMcpToolsRegistered();
    const tool = getRegisteredTools().find((t) => t.name === "prepare_purchase_and_sell");
    expect(tool).toBeDefined();
    expect(tool!.category).toBe("prepare");

    const ps4Credit = tool!.inputSchema.safeParse({
      mode: "credito",
      date: "2026-12-04",
      providerName: "Masterplay",
      lines: [
        {
          newProduct: {
            name: "PS4 Slim 1 TB + 1 control + FC 25",
            categoryName: "Consolas",
            isSerialized: true,
            suggestedPriceCOP: 850_000,
          },
          quantity: 1,
          unitCostCOP: 800_000,
          condition: "used",
          warrantyMonths: 6,
          useProvisionalSerials: true,
          salePriceCOP: 850_000,
        },
      ],
      purchasePayments: [{ accountHint: "Lulo Bank Mireya", amountCOP: 800_000 }],
      customerName: "Alejandro Arias",
      initialDepositCOP: 0,
      termMonths: 6,
    });
    expect(ps4Credit.success).toBe(true);

    // Crédito pactado por cuota: sin precio por línea.
    const agreed = tool!.inputSchema.safeParse({
      mode: "credito",
      providerName: "Cellsite",
      lines: [{ productId: "p-1", quantity: 1, unitCostCOP: 2_150_000, serialNumbers: ["350000000000001"] }],
      customerName: "Aldair",
      initialDepositCOP: 0,
      termMonths: 8,
      agreedInstallmentCOP: 510_000,
    });
    expect(agreed.success).toBe(true);

    const badMode = tool!.inputSchema.safeParse({ mode: "fiado", lines: [] });
    expect(badMode.success).toBe(false);
  });

  it("enforces blocking rule R-PAG-02 with deterministic rule IDs", () => {
    // R-PAG-02: capital payment with overdue installment -> throws
    const sched = generateSchedule({
      principal: 3_000_000,
      monthlyRate: 0.05,
      termMonths: 6,
      startDate: new Date("2026-09-01T15:00:00Z"),
    });
    expect(() =>
      applyAbonoCapital(
        { schedule: sched, outstandingPrincipal: 3_000_000 },
        500_000,
        "reduce_term",
        0.05,
        new Date("2026-12-04T15:00:00Z"),
      ),
    ).toThrow(/vencida/i);
  });

  it("enforces per-actor tool rate limits", () => {
    const uniqueActor: McpActor = {
      ...testActor,
      clientId: `rate-test-${Date.now()}`,
    };
    const now = Date.now();
    for (let i = 0; i < 40; i++) {
      expect(checkToolRateLimit(uniqueActor, "write", now).allowed).toBe(true);
    }
    const blocked = checkToolRateLimit(uniqueActor, "write", now);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("maintains 25 Spanish eval scenarios referencing valid catalog rule IDs", () => {
    expect(MCP_EVAL_SCENARIOS).toHaveLength(25);
    const ids = new Set(MCP_EVAL_SCENARIOS.map((s) => s.id));
    expect(ids.size).toBe(25);
    for (const s of MCP_EVAL_SCENARIOS) {
      for (const ruleId of s.expectedRulesReferenced) {
        expect(BUSINESS_RULES_BY_ID.has(ruleId), `Unknown rule ${ruleId} in ${s.id}`).toBe(true);
      }
    }
  });

  it("renders the 'Operaciones de agentes' section in the daily digest email", () => {
    const html = renderCollectionsDigestEmail(
      { vencenHoy: [], enMora: [], porVencer: [] },
      new Date("2026-12-04T13:00:00Z"),
      {
        agentOperations: {
          totalCalls: 12,
          blockedCount: 1,
          errorCount: 0,
          commits: [
            {
              id: "act-1",
              clientName: "Claude Code",
              actorName: "Frank",
              entityType: "credito",
              entityId: "cred-123",
              outputSummary: "Pago registrado (credito)\nCliente: Lina Paz\nMonto: $450.000 COP",
              createdAt: new Date("2026-12-04T10:00:00Z"),
            },
          ],
        },
      },
    );

    expect(html).toContain("Operaciones de agentes");
    expect(html).toContain("Claude Code");
    expect(html).toContain("Lina Paz");
    expect(html).toContain("$450.000 COP");
  });
});
