import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withAdvertisedScopes } from "@/mcp/auth";

// RFC 2606 reserved domain: never resolves to a real host.
const ORIGIN = "https://mcp.example.com";

function parseResourceMetadata(wwwAuthenticate: string | null): string | null {
  const match = wwwAuthenticate?.match(/resource_metadata="([^"]+)"/);
  return match?.[1] ?? null;
}

describe("MCP OAuth discovery (RFC 9728)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BETTER_AUTH_URL", ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("401 challenge points to the metadata route that actually exists", async () => {
    const { POST } = await import("@/app/api/mcp/route");

    const res = await POST(
      new Request(`${ORIGIN}/api/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "discovery-test", version: "0" },
          },
        }),
      }),
    );

    expect(res.status).toBe(401);
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain(
      "WWW-Authenticate",
    );

    const metadataUrl = parseResourceMetadata(
      res.headers.get("WWW-Authenticate"),
    );
    expect(metadataUrl).toBe(
      `${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`,
    );
    expect(metadataUrl).not.toContain("/api/mcp/.well-known");
  });

  it("401 challenge advertises mcp:write so clients can request write access", async () => {
    const { POST } = await import("@/app/api/mcp/route");
    const res = await POST(
      new Request(`${ORIGIN}/api/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );

    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('scope="mcp:read mcp:write"');
    expect(challenge.match(/scope="/g)).toHaveLength(1);
    expect(challenge).toContain('error="invalid_token"');
  });

  it("metadata route publishes the MCP endpoint as the resource identifier", async () => {
    const { GET } = await import(
      "@/app/.well-known/oauth-protected-resource/api/mcp/route"
    );

    const res = await GET();
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(body.resource).toBe(`${ORIGIN}/api/mcp`);
    expect(body.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
    expect(body.scopes_supported).toContain("mcp:read");
  });
});

describe("withAdvertisedScopes", () => {
  const base =
    'Bearer error="invalid_token", error_description="No authorization provided", scope="mcp:read", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/api/mcp"';

  it("replaces the existing scope param and keeps the others", () => {
    const out = withAdvertisedScopes(base);
    expect(out).toBe(base.replace('scope="mcp:read"', 'scope="mcp:read mcp:write"'));
  });

  it("appends a scope param when the challenge has none", () => {
    expect(withAdvertisedScopes('Bearer error="invalid_token"', ["mcp:read", "mcp:write"])).toBe(
      'Bearer error="invalid_token", scope="mcp:read mcp:write"',
    );
  });

  it("leaves non-Bearer or missing headers untouched", () => {
    expect(withAdvertisedScopes(null)).toBeNull();
    expect(withAdvertisedScopes('Basic realm="x"')).toBe('Basic realm="x"');
  });

  it("does not treat error_description text as the scope param", () => {
    const header = 'Bearer error="insufficient_scope", error_description="Insufficient scope", scope="mcp:read"';
    expect(withAdvertisedScopes(header)).toBe(
      'Bearer error="insufficient_scope", error_description="Insufficient scope", scope="mcp:read mcp:write"',
    );
  });
});
