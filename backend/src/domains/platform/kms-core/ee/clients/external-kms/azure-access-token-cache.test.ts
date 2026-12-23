import { describe, expect, test, vi } from "vitest";

import { AzureAccessTokenCache, TAzureAccessTokenGrant } from "./azure-access-token-cache";
import { AzureKmsFailure, TAzureKmsFailureReason } from "./azure-kms-errors";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const CREDENTIAL = {
  tenantId: "8f2b6c1e-3d4a-4b5c-9e6f-7a8b9c0d1e2f",
  clientId: "1c9d4e7a-52b3-4f60-8a1d-6e5f4c3b2a10",
  clientSecret: "s3cr3t~Value.Of-The_Client8Q",
  scope: "https://vault.azure.net/.default"
};

const setup = () => {
  const clock = { now: 1_750_000_000_000 };
  const cache = new AzureAccessTokenCache(() => clock.now);
  const advance = (ms: number) => {
    clock.now += ms;
  };
  return { cache, advance };
};

// Entra for one credential: every request issues the next token.
const tokenSource = (name: string, expiresInSeconds: number = 3599) => {
  let issued = 0;
  return vi.fn((): Promise<TAzureAccessTokenGrant> => {
    issued += 1;
    return Promise.resolve({ accessToken: `${name}-token-${issued}`, expiresInSeconds });
  });
};

const refusing = (error: unknown) => vi.fn((): Promise<TAzureAccessTokenGrant> => Promise.reject(error));

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error("Expected a rejection");
    },
    (error: unknown) => error
  );

describe("AzureAccessTokenCache.keyOf", () => {
  test("should give the same key whatever the case of the tenant and client IDs", () => {
    // Action
    const key = AzureAccessTokenCache.keyOf(CREDENTIAL);
    const upperCased = AzureAccessTokenCache.keyOf({
      ...CREDENTIAL,
      tenantId: CREDENTIAL.tenantId.toUpperCase(),
      clientId: CREDENTIAL.clientId.toUpperCase()
    });

    // Assert
    expect(upperCased).toBe(key);
  });

  test.each([
    ["client secret", { clientSecret: "s3cr3t~Value.Of-The_Client8q" }],
    ["scope", { scope: "https://managedhsm.azure.net/.default" }],
    ["tenant", { tenantId: "8f2b6c1e-3d4a-4b5c-9e6f-7a8b9c0d1e30" }],
    ["client", { clientId: "1c9d4e7a-52b3-4f60-8a1d-6e5f4c3b2a11" }]
  ])("should give another key for another %s", (_name, change) => {
    // Action
    const key = AzureAccessTokenCache.keyOf(CREDENTIAL);
    const changed = AzureAccessTokenCache.keyOf({ ...CREDENTIAL, ...change });

    // Assert
    expect(changed).not.toBe(key);
  });

  test("should not let a value slide from one field into the next", () => {
    // Action
    const key = AzureAccessTokenCache.keyOf({ ...CREDENTIAL, clientId: "ab", clientSecret: "c" });
    const shifted = AzureAccessTokenCache.keyOf({ ...CREDENTIAL, clientId: "a", clientSecret: "bc" });

    // Assert
    expect(shifted).not.toBe(key);
  });

  test("should not carry the client secret", () => {
    // Action
    const key = AzureAccessTokenCache.keyOf(CREDENTIAL);

    // Assert
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain(CREDENTIAL.clientSecret);
  });
});

describe("AzureAccessTokenCache.get", () => {
  test("should ask for a token once and reuse it", async () => {
    // Setup
    const { cache } = setup();
    const entra = tokenSource("a");

    // Action
    const first = await cache.get("a", entra);
    const second = await cache.get("a", entra);

    // Assert
    expect(first).toBe("a-token-1");
    expect(second).toBe("a-token-1");
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test("should keep a token per key", async () => {
    // Setup
    const { cache } = setup();
    await cache.get("a", tokenSource("a"));

    // Action
    const other = await cache.get("b", tokenSource("b"));

    // Assert
    expect(other).toBe("b-token-1");
  });

  test("should reuse a token until five minutes before it expires", async () => {
    // Setup
    const { cache, advance } = setup();
    const entra = tokenSource("a", 3599);
    await cache.get("a", entra);

    // Action
    advance((3599 - 300) * SECOND - 1);
    const beforeMargin = await cache.get("a", entra);
    advance(1);
    const atMargin = await cache.get("a", entra);

    // Assert
    expect(beforeMargin).toBe("a-token-1");
    expect(atMargin).toBe("a-token-2");
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test("should reuse a token that lasts a day for one hour only", async () => {
    // Setup
    const { cache, advance } = setup();
    const entra = tokenSource("a", 24 * 3600);
    await cache.get("a", entra);

    // Action
    advance(HOUR - 1);
    const withinTheHour = await cache.get("a", entra);
    advance(1);
    const afterTheHour = await cache.get("a", entra);

    // Assert
    expect(withinTheHour).toBe("a-token-1");
    expect(afterTheHour).toBe("a-token-2");
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test("should reuse a token that lasts just over ten minutes for what is left after the margin", async () => {
    // Setup
    const { cache, advance } = setup();
    const entra = tokenSource("a", 601);
    await cache.get("a", entra);

    // Action
    advance(301 * SECOND - 1);
    const beforeMargin = await cache.get("a", entra);
    advance(1);
    const atMargin = await cache.get("a", entra);

    // Assert
    expect(beforeMargin).toBe("a-token-1");
    expect(atMargin).toBe("a-token-2");
  });

  test.each([
    ["ten minutes", 600],
    ["one second", 1],
    ["zero", 0],
    ["a negative number", -3600],
    ["not a number", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["missing", undefined as unknown as number]
  ])("should hand out but not keep a token whose lifetime is %s", async (_name, expiresInSeconds) => {
    // Setup
    const { cache } = setup();
    const entra = vi
      .fn<() => Promise<TAzureAccessTokenGrant>>()
      .mockResolvedValueOnce({ accessToken: "first", expiresInSeconds })
      .mockResolvedValueOnce({ accessToken: "second", expiresInSeconds });

    // Action
    const first = await cache.get("a", entra);
    const second = await cache.get("a", entra);

    // Assert
    expect(first).toBe("first");
    expect(second).toBe("second");
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test("should drop the token it held when its replacement cannot be kept", async () => {
    // Setup
    const { cache } = setup();
    await cache.get("a", tokenSource("old"));
    await cache.refresh("a", tokenSource("short", 60));
    const entra = tokenSource("new");

    // Action
    const token = await cache.get("a", entra);

    // Assert
    expect(token).toBe("new-token-1");
  });

  test("should share one request between concurrent callers", async () => {
    // Setup
    const { cache } = setup();
    const answer = deferred<TAzureAccessTokenGrant>();
    const entra = vi.fn(() => answer.promise);

    // Action
    const first = cache.get("a", entra);
    const second = cache.get("a", entra);
    await Promise.resolve();
    answer.resolve({ accessToken: "shared", expiresInSeconds: 3599 });

    // Assert
    await expect(Promise.all([first, second])).resolves.toEqual(["shared", "shared"]);
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test("should not share a request between keys", async () => {
    // Setup
    const { cache } = setup();
    const entraA = tokenSource("a");
    const entraB = tokenSource("b");

    // Action
    const tokens = await Promise.all([cache.get("a", entraA), cache.get("b", entraB)]);

    // Assert
    expect(tokens).toEqual(["a-token-1", "b-token-1"]);
  });

  test("should give concurrent callers the same rejection and keep no token from it", async () => {
    // Setup
    const { cache } = setup();
    const answer = deferred<TAzureAccessTokenGrant>();
    const failure = new AzureKmsFailure("entra-unavailable", { status: 503 });
    const entra = vi.fn(() => answer.promise);

    // Action
    const first = rejectionOf(cache.get("a", entra));
    const second = rejectionOf(cache.get("a", entra));
    await Promise.resolve();
    answer.reject(failure);

    // Assert
    expect(await first).toBe(failure);
    expect(await second).toBe(failure);
    expect(entra).toHaveBeenCalledTimes(1);
    await expect(cache.get("a", tokenSource("next"))).resolves.toBe("next-token-1");
  });

  test("should ask again after a request that threw before it was sent", async () => {
    // Setup
    const { cache } = setup();
    const failure = new Error("threw synchronously");
    const throwing = vi.fn((): Promise<TAzureAccessTokenGrant> => {
      throw failure;
    });

    // Action
    const error = await rejectionOf(cache.get("a", throwing));

    // Assert
    expect(error).toBe(failure);
    await expect(cache.get("a", tokenSource("next"))).resolves.toBe("next-token-1");
  });

  test.each<[TAzureKmsFailureReason]>([
    ["secret-expired"],
    ["secret-invalid"],
    ["app-not-found"],
    ["tenant-not-found"],
    ["credential-refused"]
  ])("should answer with a %s refusal for 30 seconds without asking again", async (reason) => {
    // Setup
    const { cache, advance } = setup();
    const failure = new AzureKmsFailure(reason, { status: 401 });
    const entra = refusing(failure);
    await rejectionOf(cache.get("a", entra));

    // Action
    advance(30 * SECOND - 1);
    const held = await rejectionOf(cache.get("a", entra));
    const callsWhileHeld = entra.mock.calls.length;
    advance(1);
    const asked = await rejectionOf(cache.get("a", entra));

    // Assert
    expect(held).toBe(failure);
    expect(callsWhileHeld).toBe(1);
    expect(asked).toBe(failure);
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test("should hand out a token once the refusal it held is over and the credential works", async () => {
    // Setup
    const { cache, advance } = setup();
    await rejectionOf(cache.get("a", refusing(new AzureKmsFailure("secret-invalid"))));
    advance(30 * SECOND);

    // Action
    const token = await cache.get("a", tokenSource("a"));

    // Assert
    expect(token).toBe("a-token-1");
  });

  test("should hold a refusal for its own key only", async () => {
    // Setup
    const { cache } = setup();
    await rejectionOf(cache.get("a", refusing(new AzureKmsFailure("secret-invalid"))));

    // Action
    const other = await cache.get("b", tokenSource("b"));

    // Assert
    expect(other).toBe("b-token-1");
  });

  test.each([
    ["the Retry-After it was given", 20, 20 * SECOND],
    ["a fraction of a second when told so", 0.5, 500],
    ["at most 60 seconds", 3600, 60 * SECOND],
    ["15 seconds when Entra names no delay", undefined, 15 * SECOND],
    ["15 seconds when the delay is zero", 0, 15 * SECOND]
  ])("should answer with a throttling failure for %s", async (_name, retryAfterSeconds, holdMs) => {
    // Setup
    const { cache, advance } = setup();
    const failure = new AzureKmsFailure("entra-throttled", { status: 429, retryAfterSeconds });
    const entra = refusing(failure);
    await rejectionOf(cache.get("a", entra));

    // Action
    advance(holdMs - 1);
    const held = await rejectionOf(cache.get("a", entra));
    const callsWhileHeld = entra.mock.calls.length;
    advance(1);
    await rejectionOf(cache.get("a", entra));

    // Assert
    expect(held).toBe(failure);
    expect(callsWhileHeld).toBe(1);
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["Entra being unavailable", new AzureKmsFailure("entra-unavailable", { status: 503 })],
    ["Entra being unreachable", new AzureKmsFailure("entra-unreachable")],
    ["a timeout", new AzureKmsFailure("timeout")],
    ["an unexpected failure", new AzureKmsFailure("unexpected")],
    ["an error that is not an Azure failure", new Error("socket hang up")],
    ["a thrown value that is not an error", "boom"]
  ])("should ask again right after %s", async (_name, failure) => {
    // Setup
    const { cache } = setup();
    const entra = refusing(failure);
    await rejectionOf(cache.get("a", entra));

    // Action
    const error = await rejectionOf(cache.get("a", entra));

    // Assert
    expect(error).toBe(failure);
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test("should not answer with the refusal of a request once a later one for the key has succeeded", async () => {
    // Setup: a sign-in that will be refused is still in flight when a second one, started later, succeeds with a
    // token too short-lived to keep, so only a held refusal could answer the next caller.
    const { cache } = setup();
    const slow = deferred<TAzureAccessTokenGrant>();
    const refused = rejectionOf(cache.get("a", () => slow.promise));
    const later = deferred<TAzureAccessTokenGrant>();
    const succeeded = cache.refresh("a", () => later.promise);
    slow.reject(new AzureKmsFailure("secret-invalid"));
    await refused;
    later.resolve({ accessToken: "short-lived", expiresInSeconds: 60 });
    await succeeded;
    const entra = tokenSource("a");

    // Action
    const token = await cache.get("a", entra);

    // Assert
    expect(token).toBe("a-token-1");
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test("should keep handing out the token it holds when a later sign-in for the key is throttled", async () => {
    // Setup
    const { cache } = setup();
    const entra = tokenSource("a");
    await cache.get("a", entra);
    await rejectionOf(
      cache.refresh("a", refusing(new AzureKmsFailure("entra-throttled", { status: 429, retryAfterSeconds: 60 })))
    );

    // Action
    const token = await cache.get("a", entra);

    // Assert
    expect(token).toBe("a-token-1");
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["Entra being unavailable", new AzureKmsFailure("entra-unavailable", { status: 503 })],
    ["Entra being unreachable", new AzureKmsFailure("entra-unreachable")],
    ["a timeout", new AzureKmsFailure("timeout")],
    ["an error that is not an Azure failure", new Error("socket hang up")]
  ])(
    "should keep handing out the token it holds when a later sign-in for the key fails with %s",
    async (_name, failure) => {
      // Setup
      const { cache } = setup();
      const entra = tokenSource("a");
      await cache.get("a", entra);
      await rejectionOf(cache.refresh("a", refusing(failure)));

      // Action
      const token = await cache.get("a", entra);

      // Assert
      expect(token).toBe("a-token-1");
      expect(entra).toHaveBeenCalledTimes(1);
    }
  );

  test.each<[TAzureKmsFailureReason]>([
    ["secret-expired"],
    ["secret-invalid"],
    ["app-not-found"],
    ["tenant-not-found"],
    ["credential-refused"]
  ])("should drop the token it holds when a later sign-in for the key is refused with %s", async (reason) => {
    // Setup
    const { cache, advance } = setup();
    const entra = tokenSource("a");
    await cache.get("a", entra);
    const failure = new AzureKmsFailure(reason, { status: 401 });
    await rejectionOf(cache.refresh("a", refusing(failure)));

    // Action
    const rightAfter = await rejectionOf(cache.get("a", entra));
    advance(30 * SECOND - 1);
    const whileHeld = await rejectionOf(cache.get("a", entra));
    const callsWhileHeld = entra.mock.calls.length;
    advance(1);
    const afterHold = await cache.get("a", entra);

    // Assert
    expect(rightAfter).toBe(failure);
    expect(whileHeld).toBe(failure);
    expect(callsWhileHeld).toBe(1);
    expect(afterHold).toBe("a-token-2");
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test("should keep the tokens of other keys when a sign-in is refused", async () => {
    // Setup
    const { cache } = setup();
    const entra = tokenSource("b");
    await cache.get("a", tokenSource("a"));
    await cache.get("b", entra);

    // Action
    await rejectionOf(cache.refresh("a", refusing(new AzureKmsFailure("secret-expired", { status: 401 }))));
    const other = await cache.get("b", entra);

    // Assert
    expect(other).toBe("b-token-1");
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test("should answer with the held throttling failure once the token it holds has run out", async () => {
    // Setup
    const { cache, advance } = setup();
    const entra = tokenSource("a", 660);
    await cache.get("a", entra);
    advance(6 * MINUTE - SECOND);
    const failure = new AzureKmsFailure("entra-throttled", { status: 429, retryAfterSeconds: 60 });
    await rejectionOf(cache.refresh("a", refusing(failure)));

    // Action
    const whileTheTokenLasts = await cache.get("a", entra);
    advance(SECOND);
    const error = await rejectionOf(cache.get("a", entra));

    // Assert
    expect(whileTheTokenLasts).toBe("a-token-1");
    expect(error).toBe(failure);
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test("should not hand out an expired token when asking for a new one fails", async () => {
    // Setup
    const { cache, advance } = setup();
    await cache.get("a", tokenSource("a"));
    advance(HOUR);
    const failure = new AzureKmsFailure("entra-unreachable");

    // Action
    const error = await rejectionOf(cache.get("a", refusing(failure)));

    // Assert
    expect(error).toBe(failure);
  });

  test("should keep at most 500 tokens and drop the least recently used", async () => {
    // Setup
    const { cache } = setup();
    for (let i = 0; i < 500; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await cache.get(`key-${i}`, tokenSource(`first-${i}`));
    }
    await cache.get("key-0", tokenSource("unused"));
    await cache.get("key-500", tokenSource("first-500"));

    // Action
    const recentlyUsed = await cache.get("key-0", tokenSource("second-0"));
    const leastRecentlyUsed = await cache.get("key-1", tokenSource("second-1"));
    const untouched = await cache.get("key-499", tokenSource("second-499"));

    // Assert
    expect(recentlyUsed).toBe("first-0-token-1");
    expect(leastRecentlyUsed).toBe("second-1-token-1");
    expect(untouched).toBe("first-499-token-1");
  });

  test("should make room by dropping expired tokens before live ones", async () => {
    // Setup: the oldest token is the only live one once the 499 short-lived ones after it have run out.
    const { cache, advance } = setup();
    await cache.get("long-lived", tokenSource("long", 3599));
    for (let i = 0; i < 499; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await cache.get(`short-${i}`, tokenSource(`short-${i}`, 660));
    }
    advance(6 * MINUTE);
    await cache.get("newcomer", tokenSource("newcomer"));

    // Action
    const entra = tokenSource("again");
    const token = await cache.get("long-lived", entra);

    // Assert
    expect(token).toBe("long-token-1");
    expect(entra).not.toHaveBeenCalled();
  });

  test("should hold at most 500 refusals", async () => {
    // Setup
    const { cache } = setup();
    for (let i = 0; i <= 500; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await rejectionOf(cache.get(`key-${i}`, refusing(new AzureKmsFailure("secret-invalid"))));
    }

    // Action
    const dropped = await cache.get("key-0", tokenSource("first"));
    const held = await rejectionOf(cache.get("key-500", tokenSource("unused")));

    // Assert
    expect(dropped).toBe("first-token-1");
    expect(held).toBeInstanceOf(AzureKmsFailure);
  });
});

describe("AzureAccessTokenCache.refresh", () => {
  test("should ask for a token even when one is held, and replace it", async () => {
    // Setup
    const { cache } = setup();
    const entra = tokenSource("a");
    await cache.get("a", entra);

    // Action
    const refreshed = await cache.refresh("a", entra);
    const reused = await cache.get("a", entra);

    // Assert
    expect(refreshed).toBe("a-token-2");
    expect(reused).toBe("a-token-2");
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test("should ask for a token while a refusal is held, and end the hold when it succeeds", async () => {
    // Setup
    const { cache } = setup();
    await rejectionOf(cache.get("a", refusing(new AzureKmsFailure("secret-invalid"))));
    const entra = tokenSource("a");

    // Action
    const refreshed = await cache.refresh("a", entra);
    const reused = await cache.get("a", entra);

    // Assert
    expect(refreshed).toBe("a-token-1");
    expect(reused).toBe("a-token-1");
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test("should hold the refusal of the credential it was asked to prove", async () => {
    // Setup
    const { cache } = setup();
    const failure = new AzureKmsFailure("secret-invalid", { status: 401 });

    // Action
    const refused = await rejectionOf(cache.refresh("a", refusing(failure)));
    const entra = tokenSource("unused");
    const held = await rejectionOf(cache.get("a", entra));

    // Assert
    expect(refused).toBe(failure);
    expect(held).toBe(failure);
    expect(entra).not.toHaveBeenCalled();
  });

  test("should not join a request that is already in flight", async () => {
    // Setup
    const { cache } = setup();
    const slow = deferred<TAzureAccessTokenGrant>();
    const joined = cache.get("a", () => slow.promise);
    const entra = tokenSource("fresh");

    // Action
    const refreshed = await cache.refresh("a", entra);
    slow.resolve({ accessToken: "slow", expiresInSeconds: 3599 });

    // Assert
    expect(refreshed).toBe("fresh-token-1");
    await expect(joined).resolves.toBe("slow");
  });
});

// A request that refresh() replaced while it was still in flight: it answers its own caller, and the cache keeps
// what the newer request decided, whichever of the two settles last.
describe("AzureAccessTokenCache with a request that a refresh replaced", () => {
  const REFUSAL_HOLD_MS = 30 * SECOND;

  const replacedRequest = () => {
    const { cache, advance } = setup();
    const answer = deferred<TAzureAccessTokenGrant>();
    const replaced = cache.get("a", () => answer.promise);
    replaced.catch(() => undefined);
    return { cache, advance, answer, replaced };
  };

  test("should keep the token of the refresh when the replaced request is refused afterwards", async () => {
    // Setup
    const { cache, answer, replaced } = replacedRequest();
    await cache.refresh("a", tokenSource("fresh"));
    answer.reject(new AzureKmsFailure("secret-invalid", { status: 401 }));
    await rejectionOf(replaced);
    const entra = tokenSource("unused");

    // Action
    const token = await cache.get("a", entra);

    // Assert
    expect(token).toBe("fresh-token-1");
    expect(entra).not.toHaveBeenCalled();
  });

  test("should not hold the refusal of the replaced request once the refresh has succeeded", async () => {
    // Setup: the token of the refresh is taken away, so only a held refusal could answer the next caller.
    const { cache, answer, replaced } = replacedRequest();
    const fresh = await cache.refresh("a", tokenSource("fresh"));
    answer.reject(new AzureKmsFailure("secret-invalid", { status: 401 }));
    await rejectionOf(replaced);
    cache.evict("a", fresh);
    const entra = tokenSource("next");

    // Action
    const token = await cache.get("a", entra);

    // Assert
    expect(token).toBe("next-token-1");
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test("should keep holding the refusal of the refresh when the replaced request succeeds afterwards", async () => {
    // Setup
    const { cache, advance, answer, replaced } = replacedRequest();
    const failure = new AzureKmsFailure("secret-invalid", { status: 401 });
    await rejectionOf(cache.refresh("a", refusing(failure)));
    answer.resolve({ accessToken: "stale", expiresInSeconds: 3599 });
    await replaced;
    const entra = tokenSource("unused");

    // Action
    const rightAfter = await rejectionOf(cache.get("a", entra));
    advance(REFUSAL_HOLD_MS - 1);
    const whileHeld = await rejectionOf(cache.get("a", entra));

    // Assert
    expect(rightAfter).toBe(failure);
    expect(whileHeld).toBe(failure);
    expect(entra).not.toHaveBeenCalled();
  });

  test("should not keep the token of the replaced request when it succeeds after the refresh was refused", async () => {
    // Setup
    const { cache, advance, answer, replaced } = replacedRequest();
    await rejectionOf(cache.refresh("a", refusing(new AzureKmsFailure("secret-invalid", { status: 401 }))));
    answer.resolve({ accessToken: "stale", expiresInSeconds: 3599 });
    await replaced;
    advance(REFUSAL_HOLD_MS);
    const entra = tokenSource("next");

    // Action
    const token = await cache.get("a", entra);

    // Assert
    expect(token).toBe("next-token-1");
    expect(entra).toHaveBeenCalledTimes(1);
  });

  test("should not keep the token of the replaced request when it succeeds after the refresh did", async () => {
    // Setup
    const { cache, answer, replaced } = replacedRequest();
    await cache.refresh("a", tokenSource("fresh"));
    answer.resolve({ accessToken: "stale", expiresInSeconds: 3599 });
    await replaced;
    const entra = tokenSource("unused");

    // Action
    const token = await cache.get("a", entra);

    // Assert
    expect(token).toBe("fresh-token-1");
    expect(entra).not.toHaveBeenCalled();
  });

  test("should give the caller of the replaced request its own token, whatever the refresh was told", async () => {
    // Setup
    const { cache, answer, replaced } = replacedRequest();
    const refreshFailure = new AzureKmsFailure("secret-invalid", { status: 401 });
    const refreshed = await rejectionOf(cache.refresh("a", refusing(refreshFailure)));

    // Action
    answer.resolve({ accessToken: "stale", expiresInSeconds: 3599 });

    // Assert
    await expect(replaced).resolves.toBe("stale");
    expect(refreshed).toBe(refreshFailure);
  });

  test("should give the caller of the replaced request its own refusal, whatever the refresh was told", async () => {
    // Setup
    const { cache, answer, replaced } = replacedRequest();
    const failure = new AzureKmsFailure("secret-expired", { status: 401 });
    const refreshed = await cache.refresh("a", tokenSource("fresh"));

    // Action
    answer.reject(failure);

    // Assert
    expect(await rejectionOf(replaced)).toBe(failure);
    expect(refreshed).toBe("fresh-token-1");
  });

  test.each<[string, (answer: ReturnType<typeof deferred<TAzureAccessTokenGrant>>) => void]>([
    ["succeeds", (answer) => answer.resolve({ accessToken: "stale", expiresInSeconds: 3599 })],
    ["is refused", (answer) => answer.reject(new AzureKmsFailure("secret-invalid", { status: 401 }))],
    ["fails", (answer) => answer.reject(new AzureKmsFailure("entra-unavailable", { status: 503 }))]
  ])("should keep sharing the refresh still in flight after the replaced request %s", async (_name, settle) => {
    // Setup
    const { cache, answer, replaced } = replacedRequest();
    const fresh = deferred<TAzureAccessTokenGrant>();
    const refreshed = cache.refresh("a", () => fresh.promise);
    settle(answer);
    await replaced.catch(() => undefined);
    const entra = tokenSource("unused");

    // Action
    const joined = cache.get("a", entra);
    fresh.resolve({ accessToken: "fresh", expiresInSeconds: 3599 });

    // Assert
    await expect(Promise.all([refreshed, joined])).resolves.toEqual(["fresh", "fresh"]);
    expect(entra).not.toHaveBeenCalled();
  });
});

describe("AzureAccessTokenCache.evict", () => {
  test("should drop the token it is given, so the next caller signs in again", async () => {
    // Setup
    const { cache } = setup();
    const entra = tokenSource("a");
    const token = await cache.get("a", entra);

    // Action
    cache.evict("a", token);

    // Assert
    await expect(cache.get("a", entra)).resolves.toBe("a-token-2");
  });

  test("should keep the token that replaced the one it is given", async () => {
    // Setup
    const { cache } = setup();
    const entra = tokenSource("a");
    const refusedToken = await cache.get("a", entra);
    await cache.refresh("a", entra);

    // Action
    cache.evict("a", refusedToken);

    // Assert
    await expect(cache.get("a", entra)).resolves.toBe("a-token-2");
    expect(entra).toHaveBeenCalledTimes(2);
  });

  test("should leave the tokens of other keys alone", async () => {
    // Setup
    const { cache } = setup();
    const entraB = tokenSource("b");
    const tokenA = await cache.get("a", tokenSource("a"));
    await cache.get("b", entraB);

    // Action
    cache.evict("b", tokenA);
    cache.evict("unknown", tokenA);

    // Assert
    await expect(cache.get("b", entraB)).resolves.toBe("b-token-1");
    expect(entraB).toHaveBeenCalledTimes(1);
  });
});
