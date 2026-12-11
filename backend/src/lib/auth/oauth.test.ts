import crypto from "node:crypto";

import { canonicalizeOauthResourceUrl, computePkceChallenge } from "./oauth";

describe("computePkceChallenge", () => {
  test("computes the S256 challenge of a verifier", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const expected = crypto.createHash("sha256").update(verifier).digest("base64url");
    expect(computePkceChallenge(verifier)).toEqual(expected);
  });

  test("matches the RFC 7636 appendix B test vector", () => {
    expect(computePkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toEqual(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
  });
});

describe("canonicalizeOauthResourceUrl", () => {
  test.each([
    ["https://mcp.acme.com/mcp", "https://mcp.acme.com/mcp"],
    ["https://MCP.Acme.com/mcp", "https://mcp.acme.com/mcp"],
    ["https://mcp.acme.com:443/mcp", "https://mcp.acme.com/mcp"],
    ["https://mcp.acme.com./mcp", "https://mcp.acme.com/mcp"],
    ["https://mcp.acme.com/mcp/", "https://mcp.acme.com/mcp"],
    ["https://mcp.acme.com/", "https://mcp.acme.com"],
    ["https://mcp.acme.com", "https://mcp.acme.com"],
    ["https://mcp.acme.com:8443", "https://mcp.acme.com:8443"],
    ["https://bücher.example/mcp", "https://xn--bcher-kva.example/mcp"],
    ["http://localhost:8080/mcp", "http://localhost:8080/mcp"],
    ["  https://mcp.acme.com/mcp  ", "https://mcp.acme.com/mcp"]
  ])("writes %s as %s", (raw, canonical) => {
    expect(canonicalizeOauthResourceUrl(raw)).toBe(canonical);
  });

  test.each([
    "http://mcp.acme.com/mcp",
    "https://user:pass@mcp.acme.com/mcp",
    "https://mcp.acme.com/mcp?x=1",
    "https://mcp.acme.com/mcp?",
    "https://mcp.acme.com/mcp#frag",
    "ftp://mcp.acme.com",
    "not a url",
    ""
  ])("refuses %s", (raw) => {
    expect(canonicalizeOauthResourceUrl(raw)).toBeNull();
  });
});
