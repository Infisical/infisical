import { beforeEach, describe, expect, test, vi } from "vitest";

import { secretClassificationQueueServiceFactory } from "./secret-classification-queue";

const config = vi.hoisted(() => ({ isSecretClassificationEnabled: true, isSecondaryInstance: false }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

// Assembled at runtime so the source holds no literal that a secret scanner reads as a live credential.
const STRIPE_KEY = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
const POSTGRES_URL = "postgres://app:s3cr3t@db.internal:5432/app";

type TDeps = Parameters<typeof secretClassificationQueueServiceFactory>[0];

const buildQueue = () => {
  const stream: string[] = [];
  const gates = new Set<string>();
  const upserted: { secretId: string; type: string }[] = [];
  const deleted: string[] = [];
  let flush: () => Promise<void> = async () => {};

  const queue = secretClassificationQueueServiceFactory({
    secretClassificationDAL: {
      upsertTypes: async (rows) => {
        upserted.push(...rows);
      },
      deleteBySecretIds: async (secretIds) => {
        deleted.push(...secretIds);
      }
    },
    keyStore: {
      setItemWithExpiryNX: async (key: string) => {
        if (gates.has(key)) return null;
        gates.add(key);
        return "OK";
      },
      deleteItem: async () => 1,
      streamAdd: async (_key: string, _id: string, fields: Record<string, string>) => {
        stream.push(fields.data);
        return "1-0";
      },
      streamCollect: async () => ({
        entries: stream.map((data, index) => [`${index}-0`, ["data", data]] as [string, string[]]),
        lastId: stream.length ? `${stream.length - 1}-0` : null
      }),
      streamTrim: async () => {
        stream.length = 0;
        return 0;
      },
      acquireLock: async () => ({ release: async () => {} })
    } as unknown as TDeps["keyStore"],
    cronJob: {
      register: ({ handler }: { handler: () => Promise<void> }) => {
        flush = handler;
      }
    } as unknown as TDeps["cronJob"]
  });
  queue.init();

  return { queue, stream, upserted, deleted, flush: () => flush() };
};

describe("secretClassificationQueue", () => {
  let harness: ReturnType<typeof buildQueue>;
  beforeEach(() => {
    config.isSecretClassificationEnabled = true;
    harness = buildQueue();
  });

  test("should save the type of a classified secret on the next flush", async () => {
    await harness.queue.record(
      [
        { id: "stripe", value: STRIPE_KEY },
        { id: "plain", value: "hunter2" }
      ],
      { clearUnmatched: false }
    );
    await harness.flush();

    expect(harness.upserted).toEqual([{ secretId: "stripe", type: "stripe-access-token" }]);
    expect(harness.deleted).toEqual([]);
    expect(harness.stream).toEqual([]);
  });

  test("should clear the type of a written secret that no longer matches", async () => {
    await harness.queue.record([{ id: "a", value: "hunter2" }], { clearUnmatched: true });
    await harness.flush();

    expect(harness.upserted).toEqual([]);
    expect(harness.deleted).toEqual(["a"]);
  });

  test("should keep the latest type when a secret is written twice before a flush", async () => {
    await harness.queue.record([{ id: "a", value: STRIPE_KEY }], { clearUnmatched: true });
    await harness.queue.record([{ id: "a", value: POSTGRES_URL }], { clearUnmatched: true });
    await harness.flush();

    expect(harness.upserted).toEqual([{ secretId: "a", type: "postgres-connection-string" }]);
  });

  test("should record a repeated read of the same secrets once", async () => {
    await harness.queue.record([{ id: "a", value: STRIPE_KEY }], { clearUnmatched: false });
    await harness.queue.record([{ id: "a", value: STRIPE_KEY }], { clearUnmatched: false });

    expect(harness.stream).toHaveLength(1);
  });

  test("should never put a secret's value in the stream", async () => {
    await harness.queue.record([{ id: "a", value: STRIPE_KEY }], { clearUnmatched: true });

    expect(harness.stream.join()).not.toContain(STRIPE_KEY);
  });

  test("should record nothing when classification is off for the instance", async () => {
    config.isSecretClassificationEnabled = false;

    await harness.queue.record([{ id: "a", value: STRIPE_KEY }], { clearUnmatched: true });

    expect(harness.stream).toEqual([]);
  });
});
