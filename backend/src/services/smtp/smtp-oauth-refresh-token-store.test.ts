import { beforeEach, describe, expect, test, vi } from "vitest";

import { smtpOAuthRefreshTokenStoreFactory } from "./smtp-oauth-refresh-token-store";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn() } }));

type TRow = { id: string; seedFingerprint: string; encryptedRefreshToken: Buffer; createdAt: Date; updatedAt: Date };

const row = (seedFingerprint: string, encryptedRefreshToken: Buffer, updatedAt = new Date()): TRow => ({
  id: seedFingerprint,
  seedFingerprint,
  encryptedRefreshToken,
  createdAt: updatedAt,
  updatedAt
});

const SEED = { tokenUrl: "https://login.example.com/token", clientId: "client-1", refreshToken: "rt-seed" };

// one db and one Redis shared by every store, like pods
const createInstance = () => {
  const rows = new Map<string, TRow>();
  let lockQueue = Promise.resolve();

  const smtpOAuthRefreshTokenDAL = {
    findByFingerprint: vi.fn(async (seedFingerprint: string) => rows.get(seedFingerprint)),
    save: vi.fn(async (seedFingerprint: string, encryptedRefreshToken: Buffer) => {
      rows.set(seedFingerprint, row(seedFingerprint, encryptedRefreshToken));
    }),
    deleteOthersUpdatedBefore: vi.fn(async (seedFingerprint: string, updatedBefore: Date) => {
      rows.forEach((stored, key) => {
        if (key !== seedFingerprint && stored.updatedAt < updatedBefore) rows.delete(key);
      });
    })
  };

  const keyStore = {
    acquireLock: vi.fn(async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const previous = lockQueue;
      lockQueue = previous.then(() => held);
      await previous;
      return { release: async () => release() as never };
    })
  };

  const kmsRootKeyService = {
    encryptWithRootKey: () => (plainText: Buffer) => Buffer.from(`enc:${plainText.toString("base64")}`),
    decryptWithRootKey: () => async (cipherText: Buffer) => Buffer.from(cipherText.toString().slice(4), "base64")
  };

  const pod = () => smtpOAuthRefreshTokenStoreFactory({ smtpOAuthRefreshTokenDAL, keyStore, kmsRootKeyService });

  return { rows, smtpOAuthRefreshTokenDAL, keyStore, pod };
};

// revokes a refresh token as soon as it issues the next one
const createRotatingProvider = () => {
  let valid = SEED.refreshToken;
  let issued = 0;
  return async (refreshToken: string) => {
    if (refreshToken !== valid) throw new Error(`invalid_grant: ${refreshToken}`);
    issued += 1;
    valid = `rt-${issued}`;
    return { value: `at-${issued}`, nextRefreshToken: valid };
  };
};

describe("smtpOAuthRefreshTokenStoreFactory", () => {
  let instance: ReturnType<typeof createInstance>;

  beforeEach(() => {
    instance = createInstance();
  });

  test("starts from the seed and stores the rotated token encrypted", async () => {
    const exchangeFn = vi.fn(async () => ({ value: "at-1", nextRefreshToken: "rt-1" }));

    await expect(instance.pod().exchange(SEED, exchangeFn)).resolves.toBe("at-1");

    expect(exchangeFn).toHaveBeenCalledWith("rt-seed");
    const [stored] = [...instance.rows.values()];
    expect(stored.seedFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.encryptedRefreshToken.toString()).not.toContain("rt-1");
  });

  test("a restarted pod and a second pod continue from the stored token", async () => {
    const provider = createRotatingProvider();

    await instance.pod().exchange(SEED, provider);
    await expect(instance.pod().exchange(SEED, provider)).resolves.toBe("at-2");
    await expect(instance.pod().exchange(SEED, provider)).resolves.toBe("at-3");
  });

  test("pods that refresh at the same time exchange one after the other", async () => {
    const provider = createRotatingProvider();
    const slowProvider = async (refreshToken: string) => {
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      return provider(refreshToken);
    };

    const tokens = await Promise.all([
      instance.pod().exchange(SEED, slowProvider),
      instance.pod().exchange(SEED, slowProvider),
      instance.pod().exchange(SEED, slowProvider)
    ]);

    expect(tokens).toEqual(["at-1", "at-2", "at-3"]);
  });

  test("a new refresh token in the environment replaces the stored one", async () => {
    await instance.pod().exchange(SEED, async () => ({ value: "at-1", nextRefreshToken: "rt-1" }));
    const exchangeFn = vi.fn(async () => ({ value: "at-2" }));

    await instance.pod().exchange({ ...SEED, refreshToken: "rt-new-seed" }, exchangeFn);

    expect(exchangeFn).toHaveBeenCalledWith("rt-new-seed");
  });

  test("writes nothing when the provider does not rotate", async () => {
    await instance.pod().exchange(SEED, async () => ({ value: "at-1" }));
    await instance.pod().exchange(SEED, async () => ({ value: "at-2", nextRefreshToken: "rt-seed" }));

    expect(instance.smtpOAuthRefreshTokenDAL.save).not.toHaveBeenCalled();
  });

  test("keeps a rotated token it could not save and saves it on the next exchange", async () => {
    const provider = createRotatingProvider();
    const pod = instance.pod();
    instance.smtpOAuthRefreshTokenDAL.save.mockRejectedValueOnce(new Error("db down"));

    await expect(pod.exchange(SEED, provider)).resolves.toBe("at-1");
    expect(instance.rows.size).toBe(0);

    await expect(pod.exchange(SEED, provider)).resolves.toBe("at-2");
    await expect(instance.pod().exchange(SEED, provider)).resolves.toBe("at-3");
  });

  test("releases the lock and keeps the stored token when the exchange fails", async () => {
    const pod = instance.pod();

    await expect(
      pod.exchange(SEED, async () => {
        throw new Error("invalid_grant");
      })
    ).rejects.toThrow("invalid_grant");

    await expect(pod.exchange(SEED, async () => ({ value: "at-1" }))).resolves.toBe("at-1");
    expect(instance.smtpOAuthRefreshTokenDAL.save).not.toHaveBeenCalled();
  });

  test("reports a refresh that is still running elsewhere without calling the provider", async () => {
    instance.keyStore.acquireLock.mockRejectedValueOnce(new Error("lock held"));
    const exchangeFn = vi.fn(async () => ({ value: "at-1" }));

    await expect(instance.pod().exchange(SEED, exchangeFn)).rejects.toThrow(
      "Could not refresh the SMTP OAuth access token because another Infisical instance is still refreshing it, or Redis is unreachable."
    );
    expect(exchangeFn).not.toHaveBeenCalled();
  });

  test("removes rows for replaced environment values once they are stale", async () => {
    const staleFingerprint = "a".repeat(64);
    instance.rows.set(
      staleFingerprint,
      row(staleFingerprint, Buffer.from("old"), new Date(Date.now() - 31 * 24 * 60 * 60 * 1000))
    );
    const recentFingerprint = "b".repeat(64);
    instance.rows.set(recentFingerprint, row(recentFingerprint, Buffer.from("recent")));

    await instance.pod().exchange(SEED, async () => ({ value: "at-1", nextRefreshToken: "rt-1" }));

    expect(instance.rows.has(staleFingerprint)).toBe(false);
    expect(instance.rows.has(recentFingerprint)).toBe(true);
    expect(instance.rows.size).toBe(2);
  });
});
