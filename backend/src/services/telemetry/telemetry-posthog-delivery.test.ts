import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { PostHogEventTypes } from "./telemetry-types";

// Deliberately NOT mocking posthog-node. The drain trims a shard on the strength of what the SDK did
// with the batch, and that behaviour lives in the SDK's timing, not in our call order: capture()
// enqueues from a promise chain, and its queue evicts the oldest entry once full. A mocked client
// cannot see either, so an SDK upgrade that changes them would break delivery with every unit test
// still green. These tests watch the wire instead.

type TBatchEvent = Record<string, unknown>;

const received: { events: TBatchEvent[]; requests: number } = { events: [], requests: 0 };
let responseStatus = 200;
// Decides per request, for tests that refuse or delay only some batches.
let respondTo: ((batch: TBatchEvent[]) => { status: number; delayMs?: number }) | undefined;
let server: Server;
let host: string;

const mockConfig = {
  isProductionMode: true,
  TELEMETRY_ENABLED: true,
  POSTHOG_PROJECT_API_KEY: "phc_test",
  POSTHOG_HOST: "",
  INFISICAL_CLOUD: true,
  INFISICAL_DEDICATED: false,
  INTERNAL_REGION: "us"
};

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => mockConfig
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@fastify/request-context", () => ({
  requestContext: { get: vi.fn(() => undefined) }
}));

// eslint-disable-next-line import/first
import { telemetryServiceFactory } from "./telemetry-service";

const pulledEvent = (distinctId: string) => ({
  distinctId,
  event: PostHogEventTypes.SecretPulled,
  properties: { numberOfSecrets: 1 },
  organizationId: "org-1"
});

const FIRST_SHARD = `telemetry-agg-stream:${PostHogEventTypes.SecretPulled}:bucket-00`;

const createHarness = (payloadsOrShards: Record<string, unknown>[] | Record<string, Record<string, unknown>[]>) => {
  const shards = Array.isArray(payloadsOrShards) ? { [FIRST_SHARD]: payloadsOrShards } : payloadsOrShards;
  const trims: { key: string; deliveredEventsAtTrim: number }[] = [];
  const keyStore = {
    incrementBy: vi.fn(async () => 1),
    setItemWithExpiryNX: vi.fn(async () => null),
    setExpiry: vi.fn(async () => 1),
    streamAdd: vi.fn(async () => "1-0"),
    streamLength: vi.fn(async () => 0),
    getItemPrimary: vi.fn(async () => null),
    setItemWithExpiry: vi.fn(async () => "OK"),
    deleteItemIfValue: vi.fn(async () => true),
    deleteItem: vi.fn(async () => 1),
    streamRange: vi.fn(async (key: string, start: string, _end: string, count?: number) => {
      const payloads = shards[key];
      if (!payloads) return [];
      const offset = start === "-" ? 0 : Number(start.slice(1).split("-")[0]);
      return payloads
        .slice(offset, offset + (count ?? payloads.length))
        .map((p, i) => [`${offset + i + 1}-0`, ["data", JSON.stringify(p)]] as [string, string[]]);
    }),
    streamTrim: vi.fn(async (key: string, _minId: string, inclusive?: boolean) => {
      if (inclusive) trims.push({ key, deliveredEventsAtTrim: received.events.length });
      return 0;
    })
  };

  const telemetryService = telemetryServiceFactory({
    keyStore: keyStore as never,
    licenseService: new FakeLicenseService(),
    instanceConfigService: new FakeInstanceConfigService(),
    orgDAL: { findOrgById: vi.fn() } as never,
    emailDomainDAL: { find: vi.fn(async () => []) } as never
  });

  return { telemetryService, trims, keyStore };
};

describe("telemetry aggregated event delivery (real posthog-node)", () => {
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const raw = req.headers["content-encoding"] === "gzip" ? gunzipSync(body).toString() : body.toString();
        const batch = (JSON.parse(raw) as { batch?: TBatchEvent[] }).batch ?? [];
        const { status, delayMs = 0 } = respondTo?.(batch) ?? { status: responseStatus };
        received.requests += 1;
        setTimeout(() => {
          if (status === 200) received.events.push(...batch);
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end("{}");
        }, delayMs);
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    mockConfig.POSTHOG_HOST = host;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  beforeEach(() => {
    received.events = [];
    received.requests = 0;
    responseStatus = 200;
    respondTo = undefined;
    vi.clearAllMocks();
  });

  // capture() resolves a promise chain before it enqueues, so a flush in the same tick sends nothing
  // and still resolves. The shard would then be trimmed on a delivery that never happened.
  test("puts the batch on the wire before the shard is trimmed", async () => {
    const { telemetryService, trims } = createHarness([pulledEvent("user-1"), pulledEvent("user-2")]);

    await telemetryService.processAggregatedEvents();

    expect(received.events).toHaveLength(2);
    expect(trims).toHaveLength(1);
    expect(trims[0].deliveredEventsAtTrim).toBe(2);
    await telemetryService.flushAll();
  });

  // Once a full batch is queued the SDK starts sending by itself, drops a batch PostHog refuses and only logs
  // it. The flush the drain awaits then finds an empty queue and resolves.
  test("keeps the shard when PostHog refuses a batch the SDK sent in the background", async () => {
    const { telemetryService, trims } = createHarness(Array.from({ length: 1500 }, (_, i) => pulledEvent(`user-${i}`)));
    responseStatus = 400;

    await expect(telemetryService.processAggregatedEvents()).rejects.toThrow("[refused=1]");

    expect(received.requests).toBeGreaterThan(0);
    expect(trims).toHaveLength(0);
    responseStatus = 200;
    await telemetryService.flushAll();
  });

  // PostHog can only dedupe a re-sent range if the SDK passes our id and timestamp through.
  test("sends the event id and timestamp derived from the drained range", async () => {
    const { telemetryService } = createHarness([pulledEvent("user-1"), pulledEvent("user-2")]);

    await telemetryService.processAggregatedEvents();
    const firstRun = received.events.map(({ uuid, timestamp }) => ({ uuid, timestamp }));
    received.events = [];
    await telemetryService.processAggregatedEvents();

    expect(firstRun).toHaveLength(2);
    expect(firstRun[0].uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(firstRun[0].timestamp).toBe(new Date(2).toISOString());
    expect(received.events.map(({ uuid, timestamp }) => ({ uuid, timestamp }))).toEqual(firstRun);
    await telemetryService.flushAll();
  });

  // The SDK queues 1000 by default and drops the OLDEST on overflow, logged at info. One drain
  // publishes an event per aggregation group with nothing draining in between.
  test("delivers every aggregation group when a shard exceeds the SDK's default queue size", async () => {
    const groups = 1200;
    const { telemetryService } = createHarness(Array.from({ length: groups }, (_, i) => pulledEvent(`user-${i}`)));

    await telemetryService.processAggregatedEvents();

    expect(received.events).toHaveLength(groups);
    expect(received.requests).toBeGreaterThan(1);
    await telemetryService.flushAll();
  });

  // Live events share no client with the drain, so their failures say nothing about a range.
  test("ignores a live event batch PostHog refuses while a range is being published", async () => {
    const { telemetryService, trims } = createHarness([pulledEvent("user-1"), pulledEvent("user-2")]);
    let liveBatchesRefused = 0;
    respondTo = (batch) => {
      if (batch.some((event) => event.event === PostHogEventTypes.UserSignedUp)) {
        liveBatchesRefused += 1;
        return { status: 400, delayMs: 20 };
      }
      return { status: 200, delayMs: 200 };
    };

    // 20 queued live events make the shared client send by itself; PostHog refuses that batch mid-run.
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        telemetryService.sendPostHogEvents({
          event: PostHogEventTypes.UserSignedUp,
          distinctId: `live-${i}`,
          properties: {}
        } as never)
      )
    );
    await telemetryService.processAggregatedEvents();

    expect(liveBatchesRefused).toBeGreaterThan(0);
    expect(trims.map(({ key }) => key)).toEqual([FIRST_SHARD]);
    expect(received.events.filter((event) => String(event.event).endsWith(" aggregated"))).toHaveLength(2);
    await telemetryService.flushAll().catch(() => undefined);
  });

  test("delivers the other shards when PostHog refuses one range", async () => {
    const laterShard = `telemetry-agg-stream:${PostHogEventTypes.MachineIdentityLogin}:bucket-07`;
    const { telemetryService, trims, keyStore } = createHarness({
      [FIRST_SHARD]: [pulledEvent("poison")],
      [laterShard]: [{ ...pulledEvent("healthy"), event: PostHogEventTypes.MachineIdentityLogin }]
    });
    respondTo = (batch) => ({ status: batch.some((event) => event.distinct_id === "poison") ? 400 : 200 });

    await expect(telemetryService.processAggregatedEvents()).rejects.toThrow("[refused=1]");

    expect(trims.map(({ key }) => key)).toEqual([laterShard]);
    expect(received.events.map((event) => event.distinct_id)).toEqual(["healthy"]);
    // The SDK's error carries the 400, so the range counts toward being dropped as one PostHog will never accept.
    expect(keyStore.incrementBy).toHaveBeenCalledWith(
      `telemetry-agg-publish-attempts:${PostHogEventTypes.SecretPulled}:bucket-00`,
      1
    );
    await telemetryService.flushAll();
  });
});
