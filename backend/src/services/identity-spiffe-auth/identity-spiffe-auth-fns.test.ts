import { createLocalJWKSet, exportJWK, generateKeyPair, JWK, jwtVerify, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { BadRequestError } from "@app/lib/errors";

import {
  claimKidMissRefresh,
  fetchRemoteBundleJwks,
  parseSpiffeBundleJwtAuthorities
} from "./identity-spiffe-auth-fns";

const { lookupMock, requestRequestMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  requestRequestMock: vi.fn()
}));

vi.mock("node:dns/promises", () => ({
  default: { lookup: (...args: unknown[]) => lookupMock(...args) },
  lookup: (...args: unknown[]) => lookupMock(...args)
}));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    isDevelopmentMode: false,
    ALLOW_INTERNAL_IP_CONNECTIONS: false,
    SAFE_REQUEST_FORCE_DIRECT_EGRESS: false
  })
}));

vi.mock("@app/ee/services/dynamic-secret/dynamic-secret-fns", () => ({
  verifyHostInputValidity: vi.fn(async () => undefined)
}));

vi.mock("@app/lib/config/request", () => ({
  request: { request: (...args: unknown[]) => requestRequestMock(...args) }
}));

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

describe("parseSpiffeBundleJwtAuthorities", () => {
  let jwtSigningKey: JWK;
  let signedJwtSvid: string;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    jwtSigningKey = { ...(await exportJWK(publicKey)), kid: "jwt-authority-1" };
    signedJwtSvid = await new SignJWT({ sub: "spiffe://example.org/workload" })
      .setProtectedHeader({ alg: "ES256", kid: "jwt-authority-1" })
      .setAudience("infisical")
      .setExpirationTime("5m")
      .sign(privateKey);
  });

  const spireBundle = () =>
    JSON.stringify({
      keys: [
        { use: "x509-svid", kty: "EC", crv: "P-256", x: jwtSigningKey.x, y: jwtSigningKey.y, x5c: ["MIIB"] },
        { ...jwtSigningKey, use: "jwt-svid" }
      ],
      spiffe_sequence: 1,
      spiffe_refresh_hint: 300
    });

  test("verifies a JWT-SVID against the native SPIFFE bundle format", async () => {
    const jwks = parseSpiffeBundleJwtAuthorities(spireBundle());

    expect(jwks).toEqual({ keys: [{ ...jwtSigningKey, use: "sig" }] });
    const { payload } = await jwtVerify(signedJwtSvid, createLocalJWKSet(jwks), { audience: "infisical" });
    expect(payload.sub).toBe("spiffe://example.org/workload");
  });

  test.each([
    ["use: sig", { use: "sig" }],
    ["no use", {}]
  ])("keeps keys from a plain RFC 7517 JWKS (%s)", async (_, extra) => {
    const jwks = parseSpiffeBundleJwtAuthorities(JSON.stringify({ keys: [{ ...jwtSigningKey, ...extra }] }));

    await expect(jwtVerify(signedJwtSvid, createLocalJWKSet(jwks), { audience: "infisical" })).resolves.toBeDefined();
  });

  test("drops keys for other SVID types", () => {
    const jwks = parseSpiffeBundleJwtAuthorities(
      JSON.stringify({
        keys: [
          { ...jwtSigningKey, use: "wit-svid", kid: "wit" },
          { ...jwtSigningKey, use: "jwt-svid" }
        ]
      })
    );

    expect(jwks.keys.map((key) => key.kid)).toEqual(["jwt-authority-1"]);
  });

  test.each([
    ["invalid JSON", "{not json"],
    ["no keys array", JSON.stringify({ spiffe_sequence: 1 })],
    ["null", "null"],
    ["only X.509 authorities", JSON.stringify({ keys: [{ use: "x509-svid", kty: "EC", x5c: ["MIIB"] }] })]
  ])("rejects a bundle with %s", (_, bundle) => {
    expect(() => parseSpiffeBundleJwtAuthorities(bundle)).toThrow(BadRequestError);
  });
});

describe("claimKidMissRefresh", () => {
  test("claims the cooldown for the config", async () => {
    const setItemWithExpiryNX = vi.fn().mockResolvedValue("OK");

    await expect(claimKidMissRefresh({ setItemWithExpiryNX }, "config-1")).resolves.toBe(true);
    expect(setItemWithExpiryNX).toHaveBeenCalledWith("spiffe-kid-miss-refresh:config-1", 30, "1");
  });

  test("refuses while another caller holds the cooldown", async () => {
    const setItemWithExpiryNX = vi.fn().mockResolvedValue(null);

    await expect(claimKidMissRefresh({ setItemWithExpiryNX }, "config-1")).resolves.toBe(false);
  });

  test("skips the refresh when the keystore is unavailable", async () => {
    const setItemWithExpiryNX = vi.fn().mockRejectedValue(new Error("Connection is closed."));

    await expect(claimKidMissRefresh({ setItemWithExpiryNX }, "config-1")).resolves.toBe(false);
  });
});

describe("fetchRemoteBundleJwks", () => {
  beforeEach(() => {
    lookupMock.mockReset();
    requestRequestMock.mockReset();
  });

  test("rejects private or metadata endpoints before issuing a network request", async () => {
    await expect(fetchRemoteBundleJwks("https://169.254.169.254/bundle")).rejects.toThrow(BadRequestError);
    await expect(fetchRemoteBundleJwks("https://127.0.0.1:8443/bundle")).rejects.toThrow(BadRequestError);

    lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    await expect(fetchRemoteBundleJwks("https://internal.example.org/bundle")).rejects.toThrow(BadRequestError);
    expect(requestRequestMock).not.toHaveBeenCalled();
  });

  test("pins DNS, disables redirects, and passes custom CA options through safeRequest", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    requestRequestMock.mockResolvedValue({ data: '{"keys":[]}' });
    const caCert = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";

    const result = await fetchRemoteBundleJwks("https://spiffe.example.org/bundle", caCert);

    expect(result).toBe('{"keys":[]}');
    expect(requestRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "GET",
        url: "https://spiffe.example.org/bundle",
        maxRedirects: 0,
        responseType: "text",
        timeout: 10_000,
        maxContentLength: 1_048_576,
        maxBodyLength: 1_048_576,
        httpsAgent: expect.objectContaining({
          options: expect.objectContaining({
            ca: caCert,
            rejectUnauthorized: true
          })
        })
      })
    );

    const { httpsAgent } = requestRequestMock.mock.calls[0][0] as {
      httpsAgent: { options: { lookup?: (...args: unknown[]) => void } };
    };
    const resolved = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      httpsAgent.options.lookup?.("spiffe.example.org", (err: Error | null, address: string, family: number) => {
        if (err) reject(err);
        else resolve({ address, family });
      });
    });

    expect(resolved).toEqual({ address: "93.184.216.34", family: 4 });
    expect(lookupMock).toHaveBeenCalledTimes(1);
  });
});
