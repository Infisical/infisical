import { LiveRootKeys } from "../../models/live-root-keys";
import { RootKey } from "../../models/root-key";
import { RootKeyCiphertextUndecryptableError } from "../../models/root-key-ciphertext-undecryptable-error";
import { InMemoryKmsCoreStores } from "../../testing/in-memory-kms-core-stores";
import {
  bootRootKeyService,
  loadRootKeyWith,
  rootKeyReloaderFor,
  rootKeyTestEnv,
  rootKeyWrappingsFor
} from "../../testing/root-key-fixture";
import { TRootKeyReloadStores } from "./root-key-reloader";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const OTHER_KEY = "9f2c1e7a4b6d83051c2e4f6a8b0d1e3f";

// Pod B boots on root key 1; an admin stages root key 2 and pod A boots, promoting it, then writes a value with it.
const promotedElsewhere = async () => {
  const { memory, service, rootKey: podB } = await bootRootKeyService();
  await service.createRootKeyRotation();
  const env = rootKeyTestEnv();
  const podA = await loadRootKeyWith({
    transactionRunner: memory.transactionRunner,
    stores: memory.stores,
    env,
    rootKeyWrappings: rootKeyWrappingsFor(env)
  });
  const written = podA.encrypt(Buffer.from("written by pod A"));
  return { memory, podB, written, reloader: rootKeyReloaderFor(podB, memory.stores) };
};

// Reads the same rows as the pod's own stores but through a separate function, so a test can tell the two apart.
const transactionStores = (memory: InMemoryKmsCoreStores) => {
  const read = memory.stores.rootKeyConfigStore.findAll.bind(memory.stores.rootKeyConfigStore);
  const findAll = vi.fn(() => read());
  const stores: TRootKeyReloadStores = { rootKeyConfigStore: { ...memory.stores.rootKeyConfigStore, findAll } };
  return { stores, findAll };
};

describe("RootKeyReloader", () => {
  test("should load a root key another pod promoted and decrypt with it, keeping the write key", async () => {
    // Setup
    const { podB, written, reloader } = await promotedElsewhere();

    // Action
    const plain = await reloader.retrying(() => podB.decrypt(written));

    // Assert
    expect(plain.toString()).toBe("written by pod A");
    expect([podB.versions, podB.writeVersion]).toEqual([[1, 2], 1]);
  });

  test("should load once for concurrent misses", async () => {
    // Setup
    const { memory, podB, written, reloader } = await promotedElsewhere();
    const findAll = vi.spyOn(memory.stores.rootKeyConfigStore, "findAll");

    // Action
    const plains = await Promise.all(Array.from({ length: 5 }, () => reloader.retrying(() => podB.decrypt(written))));

    // Assert
    expect(plains.map((plain) => plain.toString())).toEqual(Array(5).fill("written by pod A"));
    expect(findAll).toHaveBeenCalledTimes(1);
  });

  test("should read on the caller's transaction for a miss inside one", async () => {
    // Setup
    const { memory, podB, written, reloader } = await promotedElsewhere();
    const { stores, findAll } = transactionStores(memory);
    const ownConnection = vi.spyOn(memory.stores.rootKeyConfigStore, "findAll");

    // Action
    const plain = await reloader.retrying(() => podB.decrypt(written), stores);

    // Assert
    expect(plain.toString()).toBe("written by pod A");
    expect(findAll).toHaveBeenCalledTimes(1);
    expect(ownConnection).not.toHaveBeenCalled();
  });

  test("should not wait on a load that needs its own connection when the miss is inside a transaction", async () => {
    // Setup
    const { memory, podB, written, reloader } = await promotedElsewhere();
    const { stores } = transactionStores(memory);
    let releaseConnection = () => {};
    const ownRead = memory.stores.rootKeyConfigStore.findAll.bind(memory.stores.rootKeyConfigStore);
    vi.spyOn(memory.stores.rootKeyConfigStore, "findAll").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseConnection = () => resolve(ownRead());
        })
    );
    const waitingForConnection = reloader.retrying(() => podB.decrypt(written));

    // Action
    const plain = await reloader.retrying(() => podB.decrypt(written), stores);

    // Assert
    expect(plain.toString()).toBe("written by pod A");
    releaseConnection();
    expect((await waitingForConnection).toString()).toBe("written by pod A");
  });

  test("should read on its own connection when the caller's transaction has ended", async () => {
    // Setup
    const { memory, podB, written, reloader } = await promotedElsewhere();
    const ended: TRootKeyReloadStores = {
      rootKeyConfigStore: {
        ...memory.stores.rootKeyConfigStore,
        findAll: () => Promise.reject(new Error("Transaction query already complete"))
      }
    };

    // Action
    const plain = await reloader.retrying(() => podB.decrypt(written), ended);

    // Assert
    expect(plain.toString()).toBe("written by pod A");
  });

  test("should not load for a root key older than every one it holds", async () => {
    // Setup
    const { memory } = await promotedElsewhere();
    const retired = RootKey.generate();
    const current = RootKey.generate();
    const rootKeys = LiveRootKeys.of([{ version: 2, rootKey: current }], 2);
    const written = LiveRootKeys.single(retired).encrypt(Buffer.from("old"));
    const findAll = vi.spyOn(memory.stores.rootKeyConfigStore, "findAll");

    // Action
    const result = rootKeyReloaderFor(rootKeys, memory.stores).retrying(() => rootKeys.decrypt(written));

    // Assert
    await expect(result).rejects.toBeInstanceOf(RootKeyCiphertextUndecryptableError);
    expect(findAll).not.toHaveBeenCalled();
  });

  test("should not load for a failure that is not a missing root key", async () => {
    // Setup
    const { memory, reloader } = await promotedElsewhere();
    const findAll = vi.spyOn(memory.stores.rootKeyConfigStore, "findAll");

    // Action
    const result = reloader.retrying(() => {
      throw new Error("material is damaged");
    });

    // Assert
    await expect(result).rejects.toThrow("material is damaged");
    expect(findAll).not.toHaveBeenCalled();
  });

  test("should fail with the original error when the configured key does not open the new root key", async () => {
    // Setup
    const { memory, podB, written } = await promotedElsewhere();
    const otherKek = rootKeyWrappingsFor(rootKeyTestEnv({ ENCRYPTION_KEY: OTHER_KEY }));
    const reloader = rootKeyReloaderFor(podB, memory.stores, otherKek);

    // Action
    const result = reloader.retrying(() => podB.decrypt(written));

    // Assert
    await expect(result).rejects.toBeInstanceOf(RootKeyCiphertextUndecryptableError);
    await expect(result).rejects.toThrow("root key version 2, which this instance has not loaded");
    expect(podB.has(2)).toBe(false);
  });
});
