import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import type { TAuditLogs } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log/ce/module";

import type { TMetadataScope } from "../../ce/services/dependencies";
import { AuditLogFilter } from "../models/audit-log-filter";
import type { TAuditLogReader, TAuditLogStore } from "../services/dependencies";

export type TAuditLogStoreContractSetup = () => Promise<{
  store: TAuditLogStore & TAuditLogReader;
  // An org the rows may belong to, and one of its projects.
  orgId: string;
  projectId: string;
  storedIds: (orgId: string) => Promise<string[]>;
}>;

const HOUR_MS = 60 * 60 * 1000;

const auditLogRow = (orgId: string, overrides: Partial<TAuditLogs> = {}): TAuditLogs => {
  const createdAt = new Date();
  return {
    id: randomUUID(),
    actor: "platform",
    actorMetadata: {},
    ipAddress: null,
    eventType: "create-secret",
    eventMetadata: { secretKey: "KEY" },
    userAgent: null,
    userAgentType: null,
    expiresAt: new Date(createdAt.getTime() + 24 * HOUR_MS),
    createdAt,
    updatedAt: createdAt,
    orgId,
    projectId: null,
    projectName: null,
    ...overrides
  };
};

const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

const readOf = (
  input: Omit<Parameters<typeof AuditLogFilter.create>[0], "startDate" | "endDate">,
  scopes: TMetadataScope[] = []
) => ({
  filter: AuditLogFilter.create({
    ...input,
    startDate: hoursAgo(24).toISOString(),
    endDate: hoursAgo(-1).toISOString()
  }),
  scopes
});

const PAGE = { limit: 20, offset: 0 };

// The cases every TAuditLogStore passes, Postgres and in memory alike.
export const describeAuditLogStoreContract = (name: string, setup: TAuditLogStoreContractSetup) => {
  describe(`${name} (audit log store contract)`, () => {
    test("should store every row of a batch", async () => {
      // Setup
      const { store, orgId, storedIds } = await setup();
      const rows = [auditLogRow(orgId), auditLogRow(orgId)];

      // Action
      await store.insertBatch(rows);

      // Assert
      expect((await storedIds(orgId)).sort()).toEqual(rows.map((row) => row.id).sort());
    });

    test("should store a re-inserted id once, so a retried batch is safe", async () => {
      // Setup
      const { store, orgId, storedIds } = await setup();
      const rows = [auditLogRow(orgId)];
      await store.insertBatch(rows);

      // Action
      await store.insertBatch([...rows, auditLogRow(orgId)]);

      // Assert
      expect(await storedIds(orgId)).toHaveLength(2);
    });

    test("should do nothing for an empty batch", async () => {
      // Setup
      const { store, orgId, storedIds } = await setup();

      // Action
      await store.insertBatch([]);

      // Assert
      expect(await storedIds(orgId)).toEqual([]);
    });

    test("should find the org's logs in the date range newest first, one page at a time", async () => {
      // Setup
      const { store, orgId } = await setup();
      const older = auditLogRow(orgId, { createdAt: hoursAgo(3) });
      const newer = auditLogRow(orgId, { createdAt: hoursAgo(1) });
      const outOfRange = auditLogRow(orgId, { createdAt: hoursAgo(48) });
      await store.insertBatch([older, newer, outOfRange, auditLogRow(randomUUID())]);

      // Action
      const firstPage = await store.find(readOf({ orgId }), { limit: 1, offset: 0 });
      const all = await store.find(readOf({ orgId }), PAGE);

      // Assert
      expect(firstPage.map((log) => log.id)).toEqual([newer.id]);
      expect(all.map((log) => log.id)).toEqual([newer.id, older.id]);
    });

    test("should find only the event types asked for", async () => {
      // Setup
      const { store, orgId } = await setup();
      const created = auditLogRow(orgId, { eventType: EventType.CREATE_SECRET });
      await store.insertBatch([created, auditLogRow(orgId, { eventType: EventType.DELETE_SECRET })]);

      // Action
      const logs = await store.find(readOf({ orgId, eventTypes: [EventType.CREATE_SECRET] }), PAGE);

      // Assert
      expect(logs.map((log) => log.id)).toEqual([created.id]);
    });

    test("should find the actor's logs by the id in its metadata", async () => {
      // Setup
      const { store, orgId } = await setup();
      const userId = randomUUID();
      const mine = auditLogRow(orgId, { actor: "user", actorMetadata: { userId } });
      await store.insertBatch([mine, auditLogRow(orgId, { actor: "user", actorMetadata: { userId: randomUUID() } })]);

      // Action
      const logs = await store.find(readOf({ orgId, actorId: userId }), PAGE);

      // Assert
      expect(logs.map((log) => log.id)).toEqual([mine.id]);
    });

    test("should match a secret key inside a multi-secret event", async () => {
      // Setup
      const { store, orgId, projectId } = await setup();
      const batch = auditLogRow(orgId, {
        projectId,
        eventType: EventType.UPDATE_SECRETS,
        eventMetadata: { environment: "dev", secrets: [{ secretKey: "DB_URL" }] }
      });
      const single = auditLogRow(orgId, { projectId, eventMetadata: { environment: "dev", secretKey: "DB_URL" } });
      await store.insertBatch([
        batch,
        single,
        auditLogRow(orgId, { projectId, eventMetadata: { secretKey: "OTHER" } })
      ]);

      // Action
      const logs = await store.find(readOf({ orgId, projectId, environment: "dev", secretKey: "DB_URL" }), PAGE);

      // Assert
      expect(logs.map((log) => log.id).sort()).toEqual([batch.id, single.id].sort());
    });

    test("should keep only logs every scope matches", async () => {
      // Setup
      const { store, orgId } = await setup();
      const account = auditLogRow(orgId, { eventMetadata: { accountId: "a1", folderId: "f1" } });
      const folder = auditLogRow(orgId, { eventMetadata: { folderId: "f1" } });
      const productLevel = auditLogRow(orgId, { eventMetadata: {} });
      const otherAccount = auditLogRow(orgId, { eventMetadata: { accountId: "a2", folderId: "f1" } });
      await store.insertBatch([account, folder, productLevel, otherAccount]);
      const scope: TMetadataScope = {
        anyOf: [
          { kind: "value", key: "accountId", values: ["a1"] },
          { kind: "value", key: "folderId", values: ["f1"], withoutKeys: ["accountId"] },
          { kind: "withoutKeys", keys: ["accountId", "folderId"] }
        ]
      };

      // Action
      const logs = await store.find(readOf({ orgId }, [scope]), PAGE);
      const none = await store.find(readOf({ orgId }, [scope, { anyOf: [] }]), PAGE);

      // Assert
      expect(logs.map((log) => log.id).sort()).toEqual([account.id, folder.id, productLevel.id].sort());
      expect(none).toEqual([]);
    });

    test("should match list and object list scopes", async () => {
      // Setup
      const { store, orgId } = await setup();
      const listed = auditLogRow(orgId, { eventMetadata: { serialNumbers: ["s1", "s2"] } });
      const inObjects = auditLogRow(orgId, { eventMetadata: { certificates: [{ commonName: "Example.com" }] } });
      await store.insertBatch([listed, inObjects, auditLogRow(orgId, { eventMetadata: { serialNumbers: "s1" } })]);

      // Action
      const logs = await store.find(
        readOf({ orgId }, [
          {
            anyOf: [
              { kind: "list", key: "serialNumbers", values: ["s2"] },
              { kind: "caseInsensitiveObjectList", key: "certificates", field: "commonName", value: "example.com" }
            ]
          }
        ]),
        PAGE
      );

      // Assert
      expect(logs.map((log) => log.id).sort()).toEqual([listed.id, inObjects.id].sort());
    });

    test("should count matches up to the limit", async () => {
      // Setup
      const { store, orgId } = await setup();
      await store.insertBatch([auditLogRow(orgId), auditLogRow(orgId), auditLogRow(orgId)]);

      // Action
      const capped = await store.countMatches(readOf({ orgId }), 2);
      const exact = await store.countMatches(readOf({ orgId }), 10);

      // Assert
      expect(capped).toBe(2);
      expect(exact).toBe(3);
    });

    test("should count a project's events per actor", async () => {
      // Setup
      const { store, orgId, projectId } = await setup();
      const identity = { actor: "identity", actorMetadata: { identityId: "i1", authMethod: "universal-auth" } };
      await store.insertBatch([
        auditLogRow(orgId, { projectId, ...identity }),
        auditLogRow(orgId, { projectId, ...identity }),
        auditLogRow(orgId, { projectId, eventType: EventType.DELETE_SECRET, ...identity })
      ]);

      // Action
      const counts = await store.countProjectEventsByAuthMethod({
        orgId,
        projectId,
        eventTypes: [EventType.CREATE_SECRET],
        startDate: hoursAgo(1).toISOString(),
        endDate: hoursAgo(-1).toISOString()
      });

      // Assert
      expect(counts).toEqual([{ ...identity, count: 2 }]);
    });

    test("should delete expired logs, at most the limit at a time", async () => {
      // Setup
      const { store, orgId, storedIds } = await setup();
      const expired = () => auditLogRow(orgId, { createdAt: hoursAgo(2), expiresAt: hoursAgo(1) });
      const live = auditLogRow(orgId);
      await store.insertBatch([expired(), expired(), expired(), live]);

      // Action
      const cutoff = new Date();
      const firstBatch = await store.deleteExpired(cutoff, 2);
      let deleted = firstBatch;
      while (deleted > 0) {
        // eslint-disable-next-line no-await-in-loop
        deleted = await store.deleteExpired(cutoff, 2);
      }

      // Assert
      expect(firstBatch).toBe(2);
      expect(await storedIds(orgId)).toEqual([live.id]);
    });
  });
};
