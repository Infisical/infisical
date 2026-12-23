import { createDecipheriv } from "node:crypto";

import { setupRedis } from "@app/domains/lib/testing/integration";
import { TPlanFeatures } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { DailyQuotaExceededError } from "@app/lib/errors";
import { ObjectStorageError } from "@app/services/object-storage/object-storage-errors";
import { ObjectStorageErrorReason, ObjectStorageType } from "@app/services/object-storage/object-storage-types";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { buildSessionLogAad, serializeManagedSessionLogRow, TManagedSessionLogRow } from "./mcp-session-log-chunk-fns";
import {
  MCP_SESSION_LOG_FLUSH_TRIGGER_ROWS,
  MCP_SESSION_LOG_GLOBAL_CAP_BYTES,
  MCP_SESSION_LOG_IDLE_TTL_SECONDS,
  MCP_SESSION_LOG_ORG_CAP_BYTES,
  MCP_SESSION_LOG_ROW_OVERHEAD_BYTES,
  MCP_SESSION_LOG_SESSION_CAP_BYTES
} from "./mcp-session-log-constants";
import { managedMcpSessionLogFlushQueueFactory } from "./mcp-session-log-flush-queue";
import { recordMcpSessionLogOldestRowAge } from "./mcp-session-log-metrics";
import { mcpSessionLogStore, toIndexMember } from "./mcp-session-log-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/services/object-storage/object-storage-default-fns", () => ({ isDefaultStorageConfigured: () => true }));
vi.mock("./mcp-session-log-metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-session-log-metrics")>()),
  recordMcpSessionLogOldestRowAge: vi.fn()
}));

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const PROXY_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const TARGET = { sessionId: SESSION_ID, orgId: ORG_ID, proxyId: PROXY_ID };
const TAIL = "7abc-8def-0123456789ab";

const KEYS = {
  rows: KeyStorePrefixes.AgentVaultManagedMcpLogRows(SESSION_ID),
  meta: KeyStorePrefixes.AgentVaultManagedMcpLogMeta(SESSION_ID),
  session: KeyStorePrefixes.AgentVaultManagedMcpLogSessionBytes(SESSION_ID),
  org: KeyStorePrefixes.AgentVaultManagedMcpLogOrgBytes(ORG_ID),
  global: KeyStorePrefixes.AgentVaultManagedMcpLogGlobalBytes,
  index: KeyStorePrefixes.AgentVaultManagedMcpLogIndex
};

const counters = async (keyStore: TKeyStoreFactory) =>
  (await keyStore.getItemsPrimary([KEYS.session, KEYS.org, KEYS.global])).map((value) =>
    value === null ? null : Number(value)
  );

const baseRow: TManagedSessionLogRow = {
  ts: "2026-09-16T10:31:04.221Z",
  method: "POST",
  host: "mcp.linear.app",
  port: "443",
  path: "/mcp",
  status: 200,
  decision: "brokered",
  service: "linear",
  accessBundle: null,
  serviceType: "mcp",
  via: "mcp-gateway"
};

const serialize = (row: Partial<TManagedSessionLogRow> = {}) =>
  serializeManagedSessionLogRow(PROXY_ID, { ...baseRow, ...row })!;

const rowCost = (row: Partial<TManagedSessionLogRow> = {}) =>
  Buffer.byteLength(serialize(row).rowJson) + MCP_SESSION_LOG_ROW_OVERHEAD_BYTES;

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe("managed MCP session log buffer scripts", () => {
  const redis = setupRedis();
  const newKeyStore = async () => (await redis.newKeyStore()) as TKeyStoreFactory;

  test("claims rows in order, numbered from the session's next seq, under a chunk id dated by the newest row", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    await store.admit(TARGET, serialize({ ts: "2026-09-16T10:30:00.000Z" }));

    const batch = await store.claimBatch(TARGET, TAIL);
    expect(batch?.chunkId).toBe("01a0a9c5-231d-7abc-8def-0123456789ab");
    expect(batch?.firstSeq).toBe(0);
    expect(batch?.more).toBe(false);
    expect(batch?.rows.map((row) => row.t)).toEqual([Date.parse(baseRow.ts), Date.parse("2026-09-16T10:30:00.000Z")]);

    expect(await store.commit(TARGET, batch!.chunkId)).toBe(true);
    await store.admit(TARGET, serialize());
    expect((await store.claimBatch(TARGET, TAIL))?.firstSeq).toBe(2);
  });

  test("hands a claimed batch back unchanged until it is committed", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    const first = await store.claimBatch(TARGET, TAIL);

    await store.admit(TARGET, serialize({ ts: "2026-09-16T10:35:00.000Z" }));
    const again = await store.claimBatch(TARGET, "7fff-bfff-ffffffffffff");
    expect(again?.chunkId).toBe(first?.chunkId);
    expect(again?.rows).toEqual(first?.rows);
    expect(again?.firstSeq).toBe(first?.firstSeq);
  });

  test("commits only the claimed chunk id, once, and returns the counters to zero", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    await store.admit(TARGET, serialize());
    expect(await counters(keyStore)).toEqual([2 * rowCost(), 2 * rowCost(), 2 * rowCost()]);

    const batch = await store.claimBatch(TARGET, TAIL);
    expect(await store.commit(TARGET, "01a0a9c5-231d-7000-8000-000000000000")).toBe(false);
    expect(await store.commit(TARGET, batch!.chunkId)).toBe(true);
    expect(await store.commit(TARGET, batch!.chunkId)).toBe(false);

    expect(await counters(keyStore)).toEqual([null, null, null]);
    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
    expect(await keyStore.sortedSetMembersPrimary(KEYS.index)).toEqual([]);
  });

  test("keeps rows that arrived after the claim, and the index pointing at them", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    const batch = await store.claimBatch(TARGET, TAIL);
    await store.admit(TARGET, serialize());

    await store.commit(TARGET, batch!.chunkId);
    expect(await keyStore.streamLength(KEYS.rows)).toBe(1);
    expect(await counters(keyStore)).toEqual([rowCost(), rowCost(), rowCost()]);
    expect(await keyStore.sortedSetMembersPrimary(KEYS.index)).toEqual([toIndexMember(TARGET)]);
  });

  test("never lets a subtraction take a counter below zero", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    await store.admit(TARGET, serialize());
    await keyStore.setItem(KEYS.org, 10);
    await keyStore.deleteItem(KEYS.global);

    const batch = await store.claimBatch(TARGET, TAIL);
    await store.commit(TARGET, batch!.chunkId);
    expect(await counters(keyStore)).toEqual([null, null, null]);
  });

  test("refuses a row over each cap and admits nothing for it", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);

    await keyStore.setItemWithExpiry(KEYS.session, 3600, MCP_SESSION_LOG_SESSION_CAP_BYTES - rowCost() + 1);
    expect(await store.admit(TARGET, serialize())).toEqual({ admitted: false, cap: "session", expired: 0 });
    await keyStore.deleteItem(KEYS.session);

    await keyStore.setItemWithExpiry(KEYS.org, 3600, MCP_SESSION_LOG_ORG_CAP_BYTES);
    expect(await store.admit(TARGET, serialize())).toEqual({ admitted: false, cap: "org", expired: 0 });
    await keyStore.deleteItem(KEYS.org);

    await keyStore.setItemWithExpiry(KEYS.global, 3600, 64 * 1024 * 1024);
    expect(await store.admit(TARGET, serialize())).toEqual({ admitted: false, cap: "global", expired: 0 });

    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
  });

  test("applies no per-org cap when tenant limits are not enforced", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore, { orgCapBytes: MCP_SESSION_LOG_GLOBAL_CAP_BYTES });

    await keyStore.setItemWithExpiry(KEYS.org, 3600, MCP_SESSION_LOG_ORG_CAP_BYTES);
    expect(await store.admit(TARGET, serialize())).toEqual({ admitted: true, flushNow: false, expired: 0 });

    await keyStore.setItemWithExpiry(KEYS.global, 3600, MCP_SESSION_LOG_GLOBAL_CAP_BYTES);
    expect(await store.admit(TARGET, serialize())).toEqual({ admitted: false, cap: "global", expired: 0 });
  });

  test("keeps every key of the buffer versioned and in one hash slot", () => {
    for (const key of Object.values(KEYS)) expect(key.startsWith("agent-vault-mcp-log:v1:{av-mcp-log}:")).toBe(true);
  });

  test("trims the session's rows older than an hour when a new row arrives, without the sweep", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    await store.admit(TARGET, serialize());
    const claimed = await store.claimBatch(TARGET, TAIL);
    const other = { ...TARGET, sessionId: "55555555-5555-4555-8555-555555555555" };
    await store.admit(other, serialize());

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Stream ids carry the Redis server's clock, so only this process's clock moves.
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      expect(await store.admit(TARGET, serialize())).toEqual({ admitted: true, flushNow: false, expired: 2 });
    } finally {
      vi.useRealTimers();
    }

    expect(await keyStore.streamLength(KEYS.rows)).toBe(1);
    expect(await counters(keyStore)).toEqual([rowCost(), 2 * rowCost(), 2 * rowCost()]);
    expect(await store.commit(TARGET, claimed!.chunkId)).toBe(false);
    expect(await keyStore.streamLength(KeyStorePrefixes.AgentVaultManagedMcpLogRows(other.sessionId))).toBe(1);
    expect((await keyStore.sortedSetMembersPrimary(KEYS.index)).sort()).toEqual(
      [toIndexMember(TARGET), toIndexMember(other)].sort()
    );
  });

  test("trims old rows even when a cap then refuses the new one", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    await keyStore.setItemWithExpiry(KEYS.global, 3600, MCP_SESSION_LOG_GLOBAL_CAP_BYTES + rowCost());

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      expect(await store.admit(TARGET, serialize())).toEqual({ admitted: false, cap: "global", expired: 1 });
    } finally {
      vi.useRealTimers();
    }
    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
    expect(await keyStore.sortedSetMembersPrimary(KEYS.index)).toEqual([]);
  });

  test("gives the meta key an expiry when a claim has to recreate it", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    await keyStore.deleteItem(KEYS.meta);

    expect(await store.claimBatch(TARGET, TAIL)).not.toBeNull();
    const ttl = await keyStore.ttl(KEYS.meta);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(MCP_SESSION_LOG_IDLE_TTL_SECONDS);
  });

  test("reports when the oldest buffered row arrived", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    expect(await store.oldestRowArrivedAtMs()).toBeNull();

    await store.admit(TARGET, serialize());
    const [[firstId]] = await keyStore.streamRange(KEYS.rows, "-", "+", 1);
    await sleep(5);
    await store.admit({ ...TARGET, sessionId: "55555555-5555-4555-8555-555555555555" }, serialize());
    expect(await store.oldestRowArrivedAtMs()).toBe(Number(firstId.split("-")[0]));
  });

  test("sets each counter's expiry when it is created and never refreshes it", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    expect(await keyStore.ttl(KEYS.org)).toBeGreaterThan(3500);

    await keyStore.setExpiry(KEYS.org, 100);
    await store.admit(TARGET, serialize());
    expect(await keyStore.ttl(KEYS.org)).toBeLessThanOrEqual(100);
  });

  test("asks for an upload when the session reaches the row trigger", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    const row = serialize();
    const outcomes = [];
    for (let i = 0; i < MCP_SESSION_LOG_FLUSH_TRIGGER_ROWS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      outcomes.push(await store.admit(TARGET, row));
    }
    expect(outcomes.filter((outcome) => outcome.admitted && outcome.flushNow)).toHaveLength(1);
    expect(outcomes.at(-1)).toEqual({ admitted: true, flushNow: true, expired: 0 });
  });

  test("asks for an upload when the session reaches the byte trigger", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    const big = serialize({ path: `/${"a".repeat(12 * 1024)}` });
    const outcomes = [];
    for (let i = 0; i < 90; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      outcomes.push(await store.admit(TARGET, big));
    }
    expect(outcomes.filter((outcome) => outcome.admitted && outcome.flushNow)).toHaveLength(1);
  });

  test("never puts more than 10 minutes in one batch", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize({ ts: "2026-09-16T10:00:00.000Z" }));
    await store.admit(TARGET, serialize({ ts: "2026-09-16T10:11:00.000Z" }));

    const batch = await store.claimBatch(TARGET, TAIL);
    expect(batch?.rows).toHaveLength(1);
    expect(batch?.more).toBe(true);
  });

  test("drops old rows, and a claimed batch holding any of them whole", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    await sleep(5);
    await store.admit(TARGET, serialize());
    const claimed = await store.claimBatch(TARGET, TAIL);
    await sleep(5);
    await store.admit(TARGET, serialize());

    const [[firstId]] = await keyStore.streamRange(KEYS.rows, "-", "+", 1);
    const cutoff = Number(firstId.split("-")[0]) + 1;
    expect(await store.drop(TARGET, cutoff)).toBe(2);

    expect(await store.commit(TARGET, claimed!.chunkId)).toBe(false);
    expect(await keyStore.streamLength(KEYS.rows)).toBe(1);
    expect(await counters(keyStore)).toEqual([rowCost(), rowCost(), rowCost()]);
    const next = await store.claimBatch(TARGET, "7111-9111-111111111111");
    expect(next?.rows).toHaveLength(1);
    expect(next?.chunkId).not.toBe(claimed?.chunkId);
  });

  test("drops every row of a session", async () => {
    const keyStore = await newKeyStore();
    const store = mcpSessionLogStore(keyStore);
    await store.admit(TARGET, serialize());
    await store.admit(TARGET, serialize());
    await store.claimBatch(TARGET, TAIL);

    expect(await store.drop(TARGET)).toBe(2);
    expect(await counters(keyStore)).toEqual([null, null, null]);
    expect(await keyStore.sortedSetMembersPrimary(KEYS.index)).toEqual([]);
    expect(await store.claimBatch(TARGET, TAIL)).toBeNull();
  });
});

describe("managed MCP session log uploads", () => {
  const redis = setupRedis();
  const sessionLogKey = Buffer.alloc(32, 7);

  const build = async ({
    put,
    config = { enabled: true },
    session = {}
  }: {
    put?: (input: { name: string; body: Buffer }) => Promise<{ key: string; alreadyStored: boolean }>;
    config?: { enabled: boolean };
    session?: Record<string, unknown>;
  } = {}) => {
    const keyStore = (await redis.newKeyStore()) as TKeyStoreFactory;
    const uploads: { name: string; body: Buffer }[] = [];
    const putCreateOnly = vi.fn(
      put ??
        (async (input: { name: string; body: Buffer }) => {
          uploads.push(input);
          return { key: `orgs/${ORG_ID}/sessions/${SESSION_ID}/logs/${input.name}`, alreadyStored: false };
        })
    );
    const addChunkCounts = vi.fn(async () => {});
    const claimChunk = vi.fn(async () => true);
    const queue = vi.fn(async () => {});
    const sendPostHogEvents = vi.fn(async () => {});
    const plan = { ...testFeatures(), agentVaultByoS3: true, agentVaultManagedStorage: true } as TPlanFeatures;

    const flushQueue = managedMcpSessionLogFlushQueueFactory({
      keyStore,
      queueService: { start: vi.fn(), queue },
      cronJob: { register: vi.fn() },
      agentVaultProxyDAL: {
        findByIdWithOrg: vi.fn(async () => ({
          id: PROXY_ID,
          projectId: PROJECT_ID,
          orgId: ORG_ID,
          type: "mcp-gateway",
          hosting: "managed"
        }))
      } as never,
      agentVaultSessionDAL: {
        findOne: vi.fn(async () => {
          throw new Error("the flush must read the session from the primary");
        }),
        findByIdOnPrimary: vi.fn(async () => ({
          id: SESSION_ID,
          projectId: PROJECT_ID,
          source: "app",
          userId: "user-1",
          identityId: null,
          oauthTokenSessionId: "oauth-1",
          expiresAt: null,
          revokedAt: null,
          updatedAt: new Date(),
          encryptedSessionLogKey: Buffer.from("wrapped"),
          ...session
        }))
      } as never,
      agentVaultSessionLogConfigDAL: {
        findOne: vi.fn(),
        findByProjectIdFromPrimary: vi.fn(async () => ({
          enabled: config.enabled,
          storageType: ObjectStorageType.External,
          appConnectionId: "conn-1",
          bucket: "logs",
          region: "us-east-1",
          keyPrefix: null
        }))
      } as never,
      agentVaultSessionStatsDAL: {
        transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
        claimChunk,
        addChunkCounts
      } as never,
      agentVaultLlmUsageDAL: { addChunkUsage: vi.fn() },
      licenseService: new FakeLicenseService().setPlan(ORG_ID, plan),
      kmsDataKeyService: { unwrapKey: vi.fn(async () => sessionLogKey) } as never,
      objectStorage: {
        at: () => ({
          forOrg: async () => ({
            bucket: "logs",
            namespace: () => ({ folder: () => ({ putCreateOnly }) })
          })
        })
      } as never,
      telemetryService: { sendPostHogEvents }
    });
    const store = mcpSessionLogStore(keyStore);
    return {
      keyStore,
      store,
      flushQueue,
      uploads,
      putCreateOnly,
      addChunkCounts,
      claimChunk,
      queue,
      sendPostHogEvents
    };
  };

  test("seals, uploads and commits the session's rows, then feeds and counts the chunk", async () => {
    const { keyStore, store, flushQueue, uploads, addChunkCounts, sendPostHogEvents } = await build();
    await store.admit(TARGET, serialize());
    await store.admit(TARGET, serialize({ decision: "blocked" }));

    await flushQueue.flushSession(TARGET);

    expect(uploads).toHaveLength(1);
    const [{ name, body }] = uploads;
    const chunkId = name.split("_")[1].split(".")[0];
    expect(name.endsWith(`.${PROXY_ID}.json.enc`)).toBe(true);

    const decipher = createDecipheriv("aes-256-gcm", sessionLogKey, body.subarray(0, 12));
    decipher.setAAD(buildSessionLogAad(SESSION_ID, chunkId));
    decipher.setAuthTag(body.subarray(body.length - 16));
    const records = JSON.parse(
      Buffer.concat([decipher.update(body.subarray(12, body.length - 16)), decipher.final()]).toString("utf8")
    ) as { seq: number; proxyId: string; decision: string }[];
    expect(records.map(({ seq, proxyId, decision }) => ({ seq, proxyId, decision }))).toEqual([
      { seq: 0, proxyId: PROXY_ID, decision: "brokered" },
      { seq: 1, proxyId: PROXY_ID, decision: "blocked" }
    ]);

    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
    expect(await keyStore.streamLength(KeyStorePrefixes.AgentVaultSessionLogFeed(SESSION_ID))).toBe(1);
    expect(addChunkCounts).toHaveBeenCalledWith(SESSION_ID, { requests: 2, brokered: 1 }, expect.anything());
    expect(sendPostHogEvents).toHaveBeenCalledTimes(1);
    expect(sendPostHogEvents).toHaveBeenCalledWith({
      event: PostHogEventTypes.AgentVaultSessionLogChunkAccepted,
      distinctId: `agent-vault-proxy-${PROXY_ID}`,
      organizationId: ORG_ID,
      properties: {
        orgId: ORG_ID,
        storageType: ObjectStorageType.External,
        bytes: body.length,
        records: 2,
        brokered: 1,
        passthrough: 0,
        blocked: 1,
        error: 0
      }
    });
  });

  test("a chunk S3 already holds is committed and counted once", async () => {
    const { keyStore, store, flushQueue, claimChunk } = await build({
      put: async ({ name }) => ({ key: name, alreadyStored: true })
    });
    await store.admit(TARGET, serialize());

    await flushQueue.flushSession(TARGET);
    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
    expect(claimChunk).toHaveBeenCalledTimes(1);
  });

  test("leaves the rows for the next sweep when storage fails for a while, and waits before trying again", async () => {
    const { keyStore, store, flushQueue, putCreateOnly } = await build({
      put: async () => {
        throw new ObjectStorageError({
          reason: ObjectStorageErrorReason.Temporary,
          storageType: ObjectStorageType.External
        });
      }
    });
    await store.admit(TARGET, serialize());

    await flushQueue.flushSession(TARGET);
    expect(await keyStore.streamLength(KEYS.rows)).toBe(1);
    expect(await keyStore.getItemPrimary(KeyStorePrefixes.AgentVaultManagedMcpLogStorageBackoff(PROJECT_ID))).toMatch(
      /^\d+:60000$/
    );

    await flushQueue.flushSession(TARGET);
    expect(putCreateOnly).toHaveBeenCalledTimes(1);
  });

  test("drops the batch when storage refuses it for good", async () => {
    const { keyStore, store, flushQueue } = await build({
      put: async () => {
        throw new ObjectStorageError({
          reason: ObjectStorageErrorReason.AccessDenied,
          storageType: ObjectStorageType.External
        });
      }
    });
    await store.admit(TARGET, serialize());

    await flushQueue.flushSession(TARGET);
    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
    expect(await counters(keyStore)).toEqual([null, null, null]);
  });

  test("drops the batch over the org's daily storage limit", async () => {
    const { keyStore, store, flushQueue, sendPostHogEvents } = await build({
      put: async () => {
        throw new DailyQuotaExceededError({});
      }
    });
    await store.admit(TARGET, serialize());

    await flushQueue.flushSession(TARGET);
    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
    expect(sendPostHogEvents).not.toHaveBeenCalled();
  });

  test("drops the session's rows when its logs are off", async () => {
    const { keyStore, store, flushQueue, putCreateOnly } = await build({ config: { enabled: false } });
    await store.admit(TARGET, serialize());

    await flushQueue.flushSession(TARGET);
    expect(putCreateOnly).not.toHaveBeenCalled();
    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
  });

  test("still ships a session revoked less than a day ago", async () => {
    const { store, flushQueue, uploads } = await build({ session: { revokedAt: new Date(Date.now() - 60_000) } });
    await store.admit(TARGET, serialize());

    await flushQueue.flushSession(TARGET);
    expect(uploads).toHaveLength(1);
  });

  test("the sweep drops rows older than an hour and queues one upload per session", async () => {
    const { keyStore, store, flushQueue, queue } = await build();
    await store.admit(TARGET, serialize());
    const other = { ...TARGET, sessionId: "55555555-5555-4555-8555-555555555555" };
    await store.admit(other, serialize());

    const [[firstId]] = await keyStore.streamRange(KEYS.rows, "-", "+", 1);
    vi.mocked(recordMcpSessionLogOldestRowAge).mockClear();

    await flushQueue.sweep();
    expect(queue).toHaveBeenCalledTimes(2);
    expect(await keyStore.streamLength(KEYS.rows)).toBe(1);
    const [[age]] = vi.mocked(recordMcpSessionLogOldestRowAge).mock.calls;
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThanOrEqual(Date.now() - Number(firstId.split("-")[0]));

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      await flushQueue.sweep();
    } finally {
      vi.useRealTimers();
    }
    expect(await keyStore.streamLength(KEYS.rows)).toBe(0);
    expect(await keyStore.sortedSetMembersPrimary(KEYS.index)).toEqual([]);
    expect(vi.mocked(recordMcpSessionLogOldestRowAge)).toHaveBeenLastCalledWith(0);
  });
});
