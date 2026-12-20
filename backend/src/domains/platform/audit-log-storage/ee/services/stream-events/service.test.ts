import { describe, expect, test, vi } from "vitest";

import { ProjectType, TAuditLogs } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import type { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";

import { StreamFlushDebounceCache } from "../../data-access/stream-flush-debounce-cache";
import { AuditLogStream, LogProvider } from "../../models/audit-log-stream";
import { AuditLogStreamProduct, TStreamFiltersRecord } from "../../models/stream-filters";
import { buildAuditLogStreamsStores } from "../../testing/build-audit-log-streams";
import { StreamFlushQueue } from "../helpers/stream-flush-queue";
import { StreamEventService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const setup = () => {
  const { auditLogStreamStore, streamDeliveryStore, transactionRunner } = buildAuditLogStreamsStores();
  const projectsService = new FakeProjectsService();
  const keyStore = new InMemoryKeyStore();
  const queue = new FakeQueue();
  const service = new StreamEventService(
    auditLogStreamStore,
    transactionRunner,
    projectsService,
    new StreamFlushQueue(new StreamFlushDebounceCache(keyStore), queue as unknown as TDomainQueue)
  );
  const addStream = (
    orgId: string,
    filters: TStreamFiltersRecord | null = null,
    provider: LogProvider = LogProvider.Datadog
  ) =>
    auditLogStreamStore.insert(
      AuditLogStream.create({ orgId, provider, encryptedCredentials: Buffer.from("c"), filters })
    );
  const addProject = (id: string, type: ProjectType) =>
    projectsService.rows.set(id, { id, name: id, slug: id, orgId: "org", type });
  const delivered = (streamId?: string) => streamDeliveryStore.all(streamId).map((row) => row.auditLogId);
  return {
    service,
    auditLogStreamStore,
    streamDeliveryStore,
    projectsService,
    keyStore,
    queue,
    addStream,
    addProject,
    delivered
  };
};

const log = (id: string, orgId?: string, projectId?: string) =>
  ({ id, orgId, projectId, createdAt: new Date("2026-11-19T10:00:00.000Z") }) as TAuditLogs;

const event = (id: string) => ({ id, createdAt: "2026-11-19T10:00:00.000Z", eventType: "activity-command" });

describe("StreamEventService.deliver", () => {
  test("should store nothing for no logs", async () => {
    // Setup
    const { service, streamDeliveryStore, queue } = setup();

    // Action
    await service.deliver([]);

    // Assert
    expect(streamDeliveryStore.all()).toEqual([]);
    expect(queue.jobs).toEqual([]);
  });

  test("should queue each org's logs for its streams and wake each stream once", async () => {
    // Setup
    const { service, queue, addStream, delivered } = setup();
    const [a, b] = [await addStream("org-a"), await addStream("org-b", null, LogProvider.Splunk)];

    // Action
    await service.deliver([log("1", "org-a"), log("2", "org-a"), log("3", "org-b")]);

    // Assert
    expect(delivered(a.id)).toEqual(["1", "2"]);
    expect(delivered(b.id)).toEqual(["3"]);
    expect(queue.jobs).toHaveLength(2);
    expect(queue.jobs).toContainEqual({
      queue: "audit-log-stream-outbox",
      data: { streamId: b.id, orgId: "org-b", provider: LogProvider.Splunk },
      opts: { jobId: `flush-${b.id}`, delay: 5_000, removeOnComplete: true, removeOnFail: true }
    });
  });

  test("should debounce a stream's flush for five seconds under the frozen key", async () => {
    // Setup
    const { service, keyStore, queue, addStream, delivered } = setup();
    const stream = await addStream("org-a");
    await service.deliver([log("1", "org-a")]);

    // Action
    await service.deliver([log("2", "org-a")]);

    // Assert
    expect(delivered(stream.id)).toEqual(["1", "2"]);
    expect(queue.jobs).toHaveLength(1);
    expect(await keyStore.ttl(`audit-log-stream:${stream.id}:flush-debounce`)).toBe(5);
  });

  test("should store a retried batch once", async () => {
    // Setup
    const { service, addStream, delivered } = setup();
    const stream = await addStream("org-a");
    await service.deliver([log("1", "org-a")]);

    // Action
    await service.deliver([log("1", "org-a"), log("2", "org-a")]);

    // Assert
    expect(delivered(stream.id)).toEqual(["1", "2"]);
  });

  test("should skip logs without an org and orgs without streams", async () => {
    // Setup
    const { service, streamDeliveryStore, queue, addStream } = setup();
    await addStream("org-a");

    // Action
    await service.deliver([log("1"), log("2", "org-b")]);

    // Assert
    expect(streamDeliveryStore.all()).toEqual([]);
    expect(queue.jobs).toEqual([]);
  });

  test("should not look up projects when no stream filters by product", async () => {
    // Setup
    const { service, projectsService, addStream, delivered } = setup();
    const stream = await addStream("org-a", { pamSessionActivity: { includeOutput: false } });
    const lookup = vi.spyOn(projectsService, "findProjectLabelsIncludingDeleted");

    // Action
    await service.deliver([log("1", "org-a", "project-pki")]);

    // Assert
    expect(lookup).not.toHaveBeenCalled();
    expect(delivered(stream.id)).toEqual(["1"]);
  });

  test("should give a product-scoped stream only the logs of its products", async () => {
    // Setup
    const { service, queue, addStream, addProject, delivered } = setup();
    const stream = await addStream("org-a", {
      products: [AuditLogStreamProduct.CertificateManager, AuditLogStreamProduct.Organization]
    });
    addProject("project-pki", ProjectType.CertificateManager);
    addProject("project-secrets", ProjectType.SecretManager);

    // Action
    await service.deliver([
      log("pki", "org-a", "project-pki"),
      log("secrets", "org-a", "project-secrets"),
      log("org-level", "org-a")
    ]);

    // Assert
    expect(delivered(stream.id).sort()).toEqual(["org-level", "pki"]);
    expect(queue.jobs).toHaveLength(1);
  });

  test("should neither store for nor wake a stream whose every log is filtered out", async () => {
    // Setup
    const { service, streamDeliveryStore, queue, addStream, addProject } = setup();
    await addStream("org-a", { products: [AuditLogStreamProduct.KMS] });
    addProject("project-pki", ProjectType.CertificateManager);

    // Action
    await service.deliver([log("pki", "org-a", "project-pki")]);

    // Assert
    expect(streamDeliveryStore.all()).toEqual([]);
    expect(queue.jobs).toEqual([]);
  });

  test("should give a log of a project that no longer exists only to unfiltered streams", async () => {
    // Setup
    const { service, addStream, delivered } = setup();
    const orgOnly = await addStream("org-a", { products: [AuditLogStreamProduct.Organization] });
    const catchAll = await addStream("org-a");

    // Action
    await service.deliver([log("orphan", "org-a", "project-gone")]);

    // Assert
    expect(delivered(orgOnly.id)).toEqual([]);
    expect(delivered(catchAll.id)).toEqual(["orphan"]);
  });

  test("should store the logs even when the flush can't be queued", async () => {
    // Setup
    const { service, queue, addStream, delivered } = setup();
    const stream = await addStream("org-a");
    queue.queue = async () => {
      throw new Error("redis unavailable");
    };

    // Action
    await service.deliver([log("1", "org-a")]);

    // Assert
    expect(delivered(stream.id)).toEqual(["1"]);
  });
});

describe("StreamEventService.enqueueStreamEvents", () => {
  test("should store the events it was given and wake each stream once with its provider", async () => {
    // Setup
    const { service, queue, addStream, delivered } = setup();
    const [a, b] = [await addStream("org-a"), await addStream("org-a", null, LogProvider.Custom)];

    // Action
    await service.enqueueStreamEvents([
      { streamId: a.id, orgId: "org-a", provider: a.provider, payload: event("e1") },
      { streamId: a.id, orgId: "org-a", provider: a.provider, payload: event("e2") },
      { streamId: b.id, orgId: "org-a", provider: b.provider, payload: event("e1") }
    ]);

    // Assert
    expect(delivered(a.id)).toEqual(["e1", "e2"]);
    expect(delivered(b.id)).toEqual(["e1"]);
    expect(queue.jobs.map((job) => job.data)).toEqual([
      { streamId: a.id, orgId: "org-a", provider: LogProvider.Datadog },
      { streamId: b.id, orgId: "org-a", provider: LogProvider.Custom }
    ]);
  });

  test("should store the events even when the flush can't be queued", async () => {
    // Setup
    const { service, queue, addStream, delivered } = setup();
    const stream = await addStream("org-a");
    queue.queue = async () => {
      throw new Error("redis unavailable");
    };

    // Action
    await service.enqueueStreamEvents([
      { streamId: stream.id, orgId: "org-a", provider: stream.provider, payload: event("e1") }
    ]);

    // Assert
    expect(delivered(stream.id)).toEqual(["e1"]);
  });
});

describe("StreamEventService.listActivityTargets", () => {
  test("should list only the org's streams that receive session activity", async () => {
    // Setup
    const { service, addStream } = setup();
    const withOutput = await addStream("org-a", { pamSessionActivity: { includeOutput: true } });
    const commandsOnly = await addStream("org-a", { pamSessionActivity: { includeOutput: false } });
    await addStream("org-a", { products: [AuditLogStreamProduct.PAM] });
    await addStream("org-a");
    await addStream("org-b", { pamSessionActivity: { includeOutput: true } });

    // Action
    const targets = await service.listActivityTargets("org-a");

    // Assert
    expect(targets).toEqual(
      expect.arrayContaining([
        { streamId: withOutput.id, orgId: "org-a", provider: LogProvider.Datadog, includeOutput: true },
        { streamId: commandsOnly.id, orgId: "org-a", provider: LogProvider.Datadog, includeOutput: false }
      ])
    );
    expect(targets).toHaveLength(2);
  });

  test("should read the streams from the primary", async () => {
    // Setup
    const { service, auditLogStreamStore } = setup();
    const listByOrg = vi.spyOn(auditLogStreamStore, "listByOrg");

    // Action
    await service.listActivityTargets("org-a");

    // Assert
    expect(listByOrg).toHaveBeenCalledWith("org-a", { readFrom: ReadFrom.Primary });
  });
});
