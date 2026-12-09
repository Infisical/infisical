import { afterEach, describe, expect, test, vi } from "vitest";

import { logger } from "@app/lib/logger";

import { createSelfHostedTokenProvider, TInstanceIdentity } from "./token-provider";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const SERVER_URL = "https://license.example.com";
const LICENSE_KEY = "infisical_lk_test";
const ORG_ID = "6c1f2a4e-0b7d-4e55-9a8f-1d2c3b4a5e6f";

// Build a JWT-shaped string ("header.payload.sig") whose payload carries the given exp (unix seconds).
const makeJwt = (expSeconds: number | null): string => {
  const payload = expSeconds === null ? {} : { exp: expSeconds };
  const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${encode({ alg: "HS256" })}.${encode(payload)}.sig`;
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

const provide = (getInstanceIdentity: () => Promise<TInstanceIdentity> = async () => ({})) =>
  createSelfHostedTokenProvider(LICENSE_KEY, { serverUrl: SERVER_URL, getInstanceIdentity });

const sentBody = (fetchMock: typeof fetch) => {
  const [, init] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [URL, RequestInit];
  return JSON.parse(init.body as string) as Record<string, unknown>;
};

const mockFetchReturning = (token: string) =>
  vi.fn(async () => ({
    ok: true,
    headers: new Headers(),
    json: async () => ({ token })
  })) as unknown as typeof fetch;

describe("createSelfHostedTokenProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  test("exchanges once and serves the cached token until near expiry", async () => {
    const fetchMock = mockFetchReturning(makeJwt(nowSeconds() + 3600));
    vi.stubGlobal("fetch", fetchMock);
    const provider = provide();

    const first = await provider.getToken();
    const second = await provider.getToken();

    expect(first).toBe(second);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Posts the key to the token endpoint as X-API-KEY.
    const [url, init] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe(`${SERVER_URL}/api/auth/v1/license-login`);
    expect((init.headers as Record<string, string>)["X-API-KEY"]).toBe(LICENSE_KEY);
  });

  test("re-exchanges after invalidate()", async () => {
    const fetchMock = mockFetchReturning(makeJwt(nowSeconds() + 3600));
    vi.stubGlobal("fetch", fetchMock);
    const provider = provide();

    await provider.getToken();
    provider.invalidate();
    await provider.getToken();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("re-exchanges when the cached token is within the expiry margin", async () => {
    // exp only 30s out (< 60s margin), so every read is treated as expired.
    const fetchMock = mockFetchReturning(makeJwt(nowSeconds() + 30));
    vi.stubGlobal("fetch", fetchMock);
    const provider = provide();

    await provider.getToken();
    await provider.getToken();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("single-flights concurrent exchanges", async () => {
    let resolveFetch: (value: {
      ok: boolean;
      headers: Headers;
      json: () => Promise<{ token: string }>;
    }) => void = () => {};
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    ) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchMock);
    const provider = provide();

    const token = makeJwt(nowSeconds() + 3600);
    const first = provider.getToken();
    const second = provider.getToken();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    resolveFetch({ ok: true, headers: new Headers(), json: async () => ({ token }) });
    const [a, b] = await Promise.all([first, second]);

    expect(a).toBe(token);
    expect(b).toBe(token);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("throws when the token endpoint returns an error", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 401,
      headers: new Headers({ "x-request-id": "req-abc" }),
      text: async () => "unauthorized"
    })) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchMock);
    const provider = provide();

    await expect(provider.getToken()).rejects.toThrow(/\[licenseRequestId=req-abc\] token exchange failed/);
  });

  test.each([
    [
      "the instance's org and version",
      async () => ({ orgId: ORG_ID, version: "v0.150.0" }),
      { org_id: ORG_ID, infisical_version: "v0.150.0" }
    ],
    [
      "only the version while the instance has no org",
      async () => ({ orgId: null, version: "v0.150.0" }),
      { infisical_version: "v0.150.0" }
    ],
    ["no org when the lookup fails", async () => Promise.reject(new Error("db down")), {}]
  ])("sends %s at the exchange", async (_name, getInstanceIdentity, wantBody) => {
    const fetchMock = mockFetchReturning(makeJwt(nowSeconds() + 3600));
    vi.stubGlobal("fetch", fetchMock);

    await provide(getInstanceIdentity as () => Promise<TInstanceIdentity>).getToken();

    expect(sentBody(fetchMock)).toEqual(wantBody);
  });

  test("logs a lock hint when the license is locked to another instance", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 401,
        headers: new Headers(),
        text: async () => '{"message":"license is locked","details":{"code":"license_instance_mismatch"}}'
      })) as unknown as typeof fetch
    );

    await expect(provide().getToken()).rejects.toThrow(/token exchange failed \[status=401\]/);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("locked to another Infisical instance"));
  });
});
