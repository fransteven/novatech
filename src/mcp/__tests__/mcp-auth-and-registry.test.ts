import { describe, it, expect } from "vitest";
import { z } from "zod";
import { BRAND } from "@/config/brand";
import { isAllowedOAuthRedirectUri } from "@/lib/auth";
import { API_KEY_PREFIX, verifyMcpTokenWithDeps, type VerifyTokenDeps } from "@/mcp/auth";
import { getRegisteredTools } from "@/mcp/registry";
import {
  buildMcpServerInstructions,
  ensureAllMcpToolsRegistered,
} from "@/mcp/server";
import { matchCashAccountFromList } from "@/services/agent-query-service";
import { planInstallmentAllocation } from "@/services/payment-matching-service";

function hasDisallowedSchemaKeys(obj: unknown): string[] {
  const hits: string[] = [];
  const visit = (node: unknown, path: string) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `${path}[${i}]`));
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "$ref" || k === "anyOf" || k === "oneOf") {
        hits.push(`${path}.${k}`);
      }
      visit(v, `${path}.${k}`);
    }
  };
  visit(obj, "$");
  return hits;
}

describe("Stage 3 & 4 — MCP registry schemas, auth, OAuth redirect allowlist, matching", () => {
  it("converts every registered tool schema with z.toJSONSchema without $ref or anyOf", () => {
    ensureAllMcpToolsRegistered();
    const tools = getRegisteredTools();
    expect(tools.length).toBeGreaterThanOrEqual(9);

    for (const tool of tools) {
      const jsonSchema = z.toJSONSchema(tool.inputSchema);
      const badKeys = hasDisallowedSchemaKeys(jsonSchema);
      expect(badKeys, `Tool "${tool.name}" emitted disallowed JSON Schema keys: ${badKeys.join(", ")}`).toEqual([]);
      expect(jsonSchema.type).toBe("object");
    }
  });

  it("keeps server instructions <= 2000 chars and includes BRAND and R-GEN-02", () => {
    const instructions = buildMcpServerInstructions();
    expect(instructions.length).toBeLessThanOrEqual(2000);
    expect(instructions).toContain(BRAND.name);
    expect(instructions).toContain("R-GEN-02");
  });

  it("validates API keys and rejects expired, disabled, or non-admin keys", async () => {
    const now = new Date("2026-12-04T15:00:00Z");
    const baseDeps: VerifyTokenDeps = {
      now: () => now,
      lookupOAuthToken: async () => null,
      getUserById: async (id) =>
        id === "admin-1"
          ? { id: "admin-1", name: "Frank", email: "f@test.co", role: "admin" }
          : { id: "seller-1", name: "Vendedor", email: "s@test.co", role: "seller" },
      verifyApiKey: async (key) => {
        if (key === `${API_KEY_PREFIX}valid_write`) {
          return {
            valid: true,
            key: {
              id: "k1",
              name: "Frank CLI",
              referenceId: "admin-1",
              enabled: true,
              expiresAt: new Date("2027-01-01T00:00:00Z"),
              metadata: { clientName: "Claude Code", permission: "write" },
            },
          };
        }
        if (key === `${API_KEY_PREFIX}expired`) {
          return {
            valid: true,
            key: {
              id: "k2",
              referenceId: "admin-1",
              enabled: true,
              expiresAt: new Date("2026-12-01T00:00:00Z"),
            },
          };
        }
        if (key === `${API_KEY_PREFIX}seller`) {
          return {
            valid: true,
            key: {
              id: "k3",
              referenceId: "seller-1",
              enabled: true,
            },
          };
        }
        if (key === `${API_KEY_PREFIX}revoked`) {
          return {
            valid: true,
            key: {
              id: "k4",
              referenceId: "admin-1",
              enabled: false,
            },
          };
        }
        return { valid: false, key: null };
      },
    };

    const ok = await verifyMcpTokenWithDeps(`${API_KEY_PREFIX}valid_write`, baseDeps);
    expect(ok).toBeDefined();
    expect(ok?.scopes).toEqual(["mcp:read", "mcp:write"]);
    expect((ok?.extra?.actor as { userId: string }).userId).toBe("admin-1");

    expect(await verifyMcpTokenWithDeps(`${API_KEY_PREFIX}expired`, baseDeps)).toBeUndefined();
    expect(await verifyMcpTokenWithDeps(`${API_KEY_PREFIX}seller`, baseDeps)).toBeUndefined();
    expect(await verifyMcpTokenWithDeps(`${API_KEY_PREFIX}revoked`, baseDeps)).toBeUndefined();
    expect(await verifyMcpTokenWithDeps("wrongprefix_abc", baseDeps)).toBeUndefined();
  });

  it("validates OAuth 2.1 tokens and rejects expired, revoked, disabled client, or non-admin", async () => {
    const now = new Date("2026-12-04T15:00:00Z");
    const makeDeps = (overrides: Partial<Awaited<ReturnType<VerifyTokenDeps["lookupOAuthToken"]>>>): VerifyTokenDeps => ({
      now: () => now,
      verifyApiKey: async () => ({ valid: false }),
      getUserById: async () => null,
      lookupOAuthToken: async () => ({
        tokenId: "t1",
        clientId: "chatgpt-client",
        userId: "admin-1",
        scopes: ["openid", "mcp:read"],
        expiresAt: new Date("2026-12-04T16:00:00Z"),
        revoked: null,
        clientName: "ChatGPT",
        clientDisabled: false,
        userName: "Frank",
        userRole: "admin",
        ...overrides,
      }),
    });

    const valid = await verifyMcpTokenWithDeps("opaque-token-1", makeDeps({}));
    expect(valid?.clientId).toBe("chatgpt-client");
    expect(valid?.scopes).toEqual(["mcp:read"]);

    // Expired
    expect(
      await verifyMcpTokenWithDeps("t", makeDeps({ expiresAt: new Date("2026-12-04T14:59:59Z") })),
    ).toBeUndefined();
    // Revoked
    expect(
      await verifyMcpTokenWithDeps("t", makeDeps({ revoked: new Date("2026-12-04T14:00:00Z") })),
    ).toBeUndefined();
    // Client disabled
    expect(
      await verifyMcpTokenWithDeps("t", makeDeps({ clientDisabled: true })),
    ).toBeUndefined();
    // Non-admin user
    expect(
      await verifyMcpTokenWithDeps("t", makeDeps({ userRole: "seller" })),
    ).toBeUndefined();
  });

  it("enforces OAuth redirect URI allowlist", () => {
    expect(isAllowedOAuthRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(isAllowedOAuthRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(
      isAllowedOAuthRedirectUri(
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-b3cc47c042f9a71c6832a788",
      ),
    ).toBe(true);
    expect(isAllowedOAuthRedirectUri("http://localhost:6274/oauth/callback")).toBe(true);
    expect(isAllowedOAuthRedirectUri("http://127.0.0.1:8080/cb")).toBe(true);

    expect(isAllowedOAuthRedirectUri("https://evil.example.com/steal")).toBe(false);
    expect(isAllowedOAuthRedirectUri("http://chatgpt.com/insecure")).toBe(false);
    expect(isAllowedOAuthRedirectUri("https://chatgpt.com/cb#fragment")).toBe(false);
    expect(isAllowedOAuthRedirectUri("https://evil.googleusercontent.com/r/x")).toBe(false);
  });

  it("detects ambiguous bank hints (R-CAJ-01) and plans multi-installment allocation (R-PAG-03)", () => {
    const accounts = [
      { id: "a1", name: "Nequi Juan Diego", type: "wallet", bank: "Nequi", holderName: "Juan Diego", aliases: ["nequi jd"] },
      { id: "a2", name: "Nequi Frank", type: "wallet", bank: "Nequi", holderName: "Frank", aliases: [] },
      { id: "a3", name: "Lulo Bank Mireya", type: "bank", bank: "Lulo", holderName: "Mireya", aliases: [] },
    ];

    expect(matchCashAccountFromList(accounts, "Nequi").status).toBe("ambiguous");
    expect(matchCashAccountFromList(accounts, "Nequi Juan Diego").account?.id).toBe("a1");
    expect(matchCashAccountFromList(accounts, "Lulo Mireya").account?.id).toBe("a3");

    // R-PAG-03: payment covering 2 installments + $100k surplus asks decision
    const plan = planInstallmentAllocation(
      [
        { number: 1, dueDateBogota: "2026-11-01", totalAmountCOP: 500_000, paidAmountCOP: 0, remainingCOP: 500_000, status: "vencida" },
        { number: 2, dueDateBogota: "2026-12-01", totalAmountCOP: 500_000, paidAmountCOP: 0, remainingCOP: 500_000, status: "pendiente" },
        { number: 3, dueDateBogota: "2027-01-01", totalAmountCOP: 500_000, paidAmountCOP: 0, remainingCOP: 500_000, status: "pendiente" },
      ],
      1_100_000,
    );
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0].scheduleNumber).toBe(1);
    expect(plan.steps[1].scheduleNumber).toBe(2);
    expect(plan.surplusCOP).toBe(100_000);
    expect(plan.needsSurplusDecision).toBe(true);
    expect(plan.exceedsTotalDebt).toBe(false);
  });
});
