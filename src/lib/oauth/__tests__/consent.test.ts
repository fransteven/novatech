import { describe, expect, it } from "vitest";
import {
  computeGrantedScopes,
  describeConsentError,
  getConsentScopeOptions,
  getRedirectHost,
  isOAuthAuthorizationRequest,
  parseScopeParam,
} from "@/lib/oauth/consent";

describe("isOAuthAuthorizationRequest", () => {
  it("detects the signed query Better Auth appends to /sign-in and /oauth/consent", () => {
    expect(isOAuthAuthorizationRequest({ client_id: "abc", sig: "xyz" })).toBe(true);
    expect(isOAuthAuthorizationRequest({ sig: "xyz" })).toBe(true);
    expect(isOAuthAuthorizationRequest({ client_id: ["abc"] })).toBe(true);
  });

  it("is false for a plain visit, so logged-in users still go to the dashboard", () => {
    expect(isOAuthAuthorizationRequest({})).toBe(false);
    expect(isOAuthAuthorizationRequest({ redirect: "/settings/agentes" })).toBe(false);
    expect(isOAuthAuthorizationRequest({ client_id: "" })).toBe(false);
  });
});

describe("parseScopeParam", () => {
  it("splits on whitespace and drops duplicates and blanks", () => {
    expect(parseScopeParam("openid  mcp:read mcp:read\tmcp:write")).toEqual([
      "openid",
      "mcp:read",
      "mcp:write",
    ]);
    expect(parseScopeParam(null)).toEqual([]);
  });
});

describe("getConsentScopeOptions", () => {
  it("offers write only when the client asked for mcp:write", () => {
    expect(getConsentScopeOptions(["mcp:read"])).toEqual({
      canGrantReadOnly: true,
      canGrantWrite: false,
    });
    expect(getConsentScopeOptions(["mcp:read", "mcp:write"])).toEqual({
      canGrantReadOnly: true,
      canGrantWrite: true,
    });
  });

  it("treats openid as read access, matching verifyMcpToken", () => {
    expect(getConsentScopeOptions(["openid", "profile"]).canGrantReadOnly).toBe(true);
  });

  it("offers nothing when the client asked for no MCP-capable scope", () => {
    expect(getConsentScopeOptions(["profile", "email"])).toEqual({
      canGrantReadOnly: false,
      canGrantWrite: false,
    });
  });
});

describe("computeGrantedScopes", () => {
  it("never adds a scope the client did not request (Better Auth rejects it)", () => {
    const requested = ["mcp:read"];
    expect(computeGrantedScopes(requested, true)).toEqual(["mcp:read"]);
    expect(computeGrantedScopes(["openid", "profile"], true)).toEqual([
      "openid",
      "profile",
    ]);
  });

  it("drops mcp:write for read-only consent and keeps the rest", () => {
    expect(
      computeGrantedScopes(["openid", "offline_access", "mcp:read", "mcp:write"], false),
    ).toEqual(["openid", "offline_access", "mcp:read"]);
  });

  it("keeps mcp:write when write access is granted", () => {
    expect(computeGrantedScopes(["mcp:read", "mcp:write"], true)).toEqual([
      "mcp:read",
      "mcp:write",
    ]);
  });

  it("keeps mcp:write when it is the only MCP scope, since read-only cannot be expressed", () => {
    expect(computeGrantedScopes(["mcp:write"], false)).toEqual(["mcp:write"]);
  });

  it("returns a subset of what was requested in every case", () => {
    const cases = [[], ["mcp:read"], ["mcp:write"], ["openid", "mcp:write"], ["profile"]];
    for (const requested of cases) {
      for (const grantWrite of [true, false]) {
        const granted = computeGrantedScopes(requested, grantWrite);
        expect(granted.every((s) => requested.includes(s))).toBe(true);
      }
    }
  });
});

describe("getRedirectHost", () => {
  it("returns the host the client will be sent back to", () => {
    expect(getRedirectHost("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(
      "chatgpt.com",
    );
    expect(getRedirectHost("http://localhost:4567/callback")).toBe("localhost:4567");
  });

  it("returns null for missing or invalid URIs", () => {
    expect(getRedirectHost(null)).toBeNull();
    expect(getRedirectHost("not a url")).toBeNull();
  });
});

describe("describeConsentError", () => {
  it("explains an expired or altered signed request", () => {
    expect(describeConsentError({ status: 400, error: "invalid_signature" })).toMatch(
      /expiró o fue modificada/,
    );
    expect(describeConsentError({ status: 400, error_description: "missing oauth query" })).toMatch(
      /expiró o fue modificada/,
    );
  });

  it("explains a scope that was not originally requested", () => {
    expect(
      describeConsentError({ status: 400, error_description: "Scope not originally requested" }),
    ).toMatch(/no solicitó ese nivel de permiso/);
  });

  it("explains an expired session", () => {
    expect(describeConsentError({ status: 401 })).toMatch(/sesión expiró/);
  });

  it("falls back to the server message, then to a generic one", () => {
    expect(describeConsentError({ status: 500, message: "boom" })).toBe("boom");
    expect(describeConsentError(null)).toMatch(/No se pudo procesar/);
  });
});
