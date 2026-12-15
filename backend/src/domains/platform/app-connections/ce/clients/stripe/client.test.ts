import { AxiosError } from "axios";
import RE2 from "re2";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { postMock } = vi.hoisted(() => ({
  postMock: vi.fn<(url: string, body?: unknown, config?: unknown) => Promise<unknown>>()
}));

vi.mock("@app/lib/config/request", () => ({
  request: { post: postMock, get: vi.fn() }
}));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

// eslint-disable-next-line import/first
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

// eslint-disable-next-line import/first
import { AppConnectionProvider } from "../../models/app-connection-enums";
// eslint-disable-next-line import/first
import {
  STRIPE_PREVIEW_API_VERSION,
  StripeClient,
  stripeAppRequestConfig,
  stripeMerchantRequestConfig,
  withIdempotencyKey
} from "./client";

const UUID_PATTERN = new RE2("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");

const instanceConfigService = new FakeInstanceConfigService({
  env: { INF_APP_CONNECTION_STRIPE_SECRET_KEY: "sk_test_app" }
});

type TStored = { accountId: string; refreshToken: string };

// Fake connection row, so a second refresh sees the token the first one stored.
let stored: TStored;

const connectionAccessService = {
  reveal: vi.fn(async (...args: [string, unknown?]) => ({
    id: args[0],
    app: AppConnectionProvider.Stripe,
    orgId: "org-id",
    projectId: null,
    credentials: { ...stored },
    credentialsHash: "stored-hash"
  })),
  saveRefreshedCredentials: vi.fn(async (_id: string, credentials: unknown) => {
    stored = credentials as TStored;
  })
};

/** A single mutex per resource, which is the contract redlock gives across pods. */
const makeKeyStore = () => {
  let tail = Promise.resolve();
  const release = vi.fn();

  return {
    release,
    acquireLock: vi.fn(async () => {
      let unlock!: () => void;
      const previous = tail;
      tail = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await previous;
      return {
        release: async () => {
          release();
          unlock();
          return {} as never;
        }
      };
    })
  };
};

let keyStore: ReturnType<typeof makeKeyStore>;

const authorize = () =>
  new StripeClient(
    { id: "connection-id" },
    {
      connectionAccessService: connectionAccessService as never,
      kmsDataKeyService: {} as never,
      keyStore: keyStore as never,
      instanceConfigService
    }
  ).assertAuthorized();

const oauthError = (status: number, error: string, description: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as never,
    data: { error, error_description: description }
  });

const refreshed = (refreshToken: string, accountId = "acct_123") => ({
  data: { access_token: "rk_unused", refresh_token: refreshToken, account_id: accountId }
});

const sentRefreshToken = (call: number) => (postMock.mock.calls[call][1] as URLSearchParams).get("refresh_token");

describe("StripeClient.assertAuthorized", () => {
  beforeEach(() => {
    stored = { accountId: "acct_123", refreshToken: "rt_1" };
    keyStore = makeKeyStore();
    postMock.mockReset();
    connectionAccessService.reveal.mockClear();
    connectionAccessService.saveRefreshedCredentials.mockClear();
  });

  it("refreshes on every call with the app key as a bearer token and stores only the new refresh token", async () => {
    postMock.mockResolvedValueOnce(refreshed("rt_2")).mockResolvedValueOnce(refreshed("rt_3"));

    await authorize();
    await authorize();

    const config = postMock.mock.calls[0][2] as { headers: Record<string, string>; auth?: unknown };

    expect(config.headers.Authorization).toBe("Bearer sk_test_app");
    expect(config.auth).toBeUndefined();
    expect((postMock.mock.calls[0][1] as URLSearchParams).get("grant_type")).toBe("refresh_token");
    expect([sentRefreshToken(0), sentRefreshToken(1)]).toEqual(["rt_1", "rt_2"]);
    expect(stored).toEqual({ accountId: "acct_123", refreshToken: "rt_3" });
  });

  it("reads the stored token from the primary, not a replica that may hold a spent one", async () => {
    postMock.mockResolvedValue(refreshed("rt_2"));

    await authorize();

    expect(connectionAccessService.reveal).toHaveBeenCalledWith("connection-id", { readFrom: "primary" });
  });

  it("runs concurrent refreshes one at a time, so the second presents the token the first stored", async () => {
    let finishFirst!: () => void;
    postMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = () => resolve(refreshed("rt_2"));
          })
      )
      .mockResolvedValueOnce(refreshed("rt_3"));

    const first = authorize();
    const second = authorize();

    await vi.waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    finishFirst();
    await Promise.all([first, second]);

    expect([sentRefreshToken(0), sentRefreshToken(1)]).toEqual(["rt_1", "rt_2"]);
    expect(stored.refreshToken).toBe("rt_3");
  });

  it("asks for a reinstall when the refresh token was revoked, without echoing Stripe's description", async () => {
    postMock.mockRejectedValue(oauthError(400, "invalid_grant", "Refresh token does not exist: rt_1"));

    const error = (await authorize().catch((e: Error) => e)) as Error;

    expect(error.message).toBe(
      "Infisical is no longer authorized on Stripe account 'acct_123'. This happens when the Infisical app is uninstalled from the Stripe account. Reinstall the app and reconnect this connection."
    );
    expect(error.message).not.toContain("rt_1");
    expect(connectionAccessService.saveRefreshedCredentials).not.toHaveBeenCalled();
    expect(keyStore.release).toHaveBeenCalledTimes(1);
  });

  it("does not blame an uninstall for a Stripe outage", async () => {
    postMock.mockRejectedValue(oauthError(503, "api_error", "Service unavailable for rt_1"));

    await expect(authorize()).rejects.toThrow(
      "Infisical could not confirm its access to Stripe account 'acct_123' (status 503). Try again shortly."
    );
  });

  it("says the connection is busy when the refresh lock cannot be acquired", async () => {
    keyStore.acquireLock.mockRejectedValueOnce(new Error("lock timeout"));

    await expect(authorize()).rejects.toThrow("Another operation on this Stripe connection is still in progress");
    expect(postMock).not.toHaveBeenCalled();
  });

  it("refuses tokens Stripe issued for a different account", async () => {
    postMock.mockResolvedValue(refreshed("rt_other", "acct_other"));

    await expect(authorize()).rejects.toThrow(/bound to 'acct_123'/);
    expect(connectionAccessService.saveRefreshedCredentials).not.toHaveBeenCalled();
  });

  it("names the stranded connection when the refreshed token cannot be saved", async () => {
    postMock.mockResolvedValue(refreshed("rt_2"));
    connectionAccessService.saveRefreshedCredentials.mockRejectedValueOnce(new Error("connection terminated"));

    await expect(authorize()).rejects.toThrow(
      "Infisical refreshed its access to Stripe account 'acct_123' but could not save it. Reinstall the app and reconnect this connection."
    );
  });
});

describe("StripeClient.validateCredentials", () => {
  beforeEach(() => {
    postMock.mockReset();
  });

  it("does not echo the rejected authorization code back to the user", async () => {
    postMock.mockRejectedValue(oauthError(400, "invalid_grant", "Authorization code does not exist: ac_secret"));

    const error = (await new StripeClient(
      {
        credentials: { code: "ac_secret" }
      } as never,
      { instanceConfigService }
    )
      .validateCredentials()
      .catch((e: Error) => e)) as Error;

    expect(error.message).toBe(
      "The Stripe authorization expired or was already used. Install the app from Stripe again to reconnect."
    );
    expect(error.message).not.toContain("ac_secret");
  });
});

describe("stripe request configs", () => {
  it("authenticates as the app and names the account", () => {
    const config = stripeAppRequestConfig("acct_123", "sk_test_app");

    expect(config.headers).toEqual({
      Authorization: "Bearer sk_test_app",
      "Stripe-Version": STRIPE_PREVIEW_API_VERSION,
      "Stripe-Context": "acct_123"
    });
  });

  it("authenticates as a merchant key without context or preview version", () => {
    const config = stripeMerchantRequestConfig("rk_test_merchant");

    expect(config.headers).toEqual({ Authorization: "Bearer rk_test_merchant" });
  });

  it("adds an idempotency key without dropping existing headers", () => {
    const config = withIdempotencyKey(stripeAppRequestConfig("acct_123", "sk_test_app"));
    const idempotencyKey = config.headers?.["Idempotency-Key"] as string;

    expect(config.headers?.["Stripe-Context"]).toBe("acct_123");
    expect(UUID_PATTERN.test(idempotencyKey), `expected a UUID, got "${idempotencyKey}"`).toBe(true);
  });
});
