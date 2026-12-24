import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import type { TAuditLogs } from "@app/db/schemas";
import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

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

// Postgres answers a DATE column with a Date at local midnight, so its day is read in local time.
const dayOf = (date: unknown) => {
  if (typeof date === "string") return date;
  const day = date as Date;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
};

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
      const beforeRange = auditLogRow(orgId, { createdAt: hoursAgo(48) });
      const afterRange = auditLogRow(orgId, { createdAt: hoursAgo(-2) });
      await store.insertBatch([older, newer, beforeRange, afterRange, auditLogRow(randomUUID())]);

      // Action
      const firstPage = await store.find(readOf({ orgId }), { limit: 1, offset: 0 });
      const secondPage = await store.find(readOf({ orgId }), { limit: 1, offset: 1 });
      const all = await store.find(readOf({ orgId }), PAGE);

      // Assert
      expect(firstPage.map((log) => log.id)).toEqual([newer.id]);
      expect(secondPage.map((log) => log.id)).toEqual([older.id]);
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

    test("should find the event classes asked for, including management, which is every event of no other class", async () => {
      // Setup
      const { store, orgId } = await setup();
      const management = auditLogRow(orgId, { eventType: EventType.CREATE_SECRET });
      const dataAccess = auditLogRow(orgId, { eventType: EventType.GET_SECRET });
      const login = auditLogRow(orgId, { eventType: EventType.LOGIN_IDENTITY_UNIVERSAL_AUTH });
      await store.insertBatch([management, dataAccess, login]);

      // Action
      const managementLogs = await store.find(readOf({ orgId, eventClasses: [AuditLogEventClass.Management] }), PAGE);
      const authenticationLogs = await store.find(
        readOf({ orgId, eventClasses: [AuditLogEventClass.Authentication] }),
        PAGE
      );

      // Assert
      expect(managementLogs.map((log) => log.id)).toEqual([management.id]);
      expect(authenticationLogs.map((log) => log.id)).toEqual([login.id]);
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

    test("should find an actor type's logs, and an identity's by the id its type keeps", async () => {
      // Setup
      const { store, orgId } = await setup();
      const identityId = randomUUID();
      const identity = auditLogRow(orgId, { actor: ActorType.IDENTITY, actorMetadata: { identityId } });
      const otherIdentity = auditLogRow(orgId, {
        actor: ActorType.IDENTITY,
        actorMetadata: { identityId: randomUUID() }
      });
      await store.insertBatch([
        identity,
        otherIdentity,
        auditLogRow(orgId, { actor: ActorType.USER, actorMetadata: { userId: identityId } })
      ]);

      // Action
      const byType = await store.find(readOf({ orgId, actorType: ActorType.IDENTITY }), PAGE);
      const byId = await store.find(readOf({ orgId, actorType: ActorType.IDENTITY, actorId: identityId }), PAGE);

      // Assert
      expect(byType.map((log) => log.id).sort()).toEqual([identity.id, otherIdentity.id].sort());
      expect(byId.map((log) => log.id)).toEqual([identity.id]);
    });

    test("should find a project's secret events by environment and secret path", async () => {
      // Setup
      const { store, orgId, projectId } = await setup();
      const location = { environment: "dev", secretPath: "/app" };
      const matching = auditLogRow(orgId, { projectId, eventMetadata: { ...location, secretKey: "A" } });
      const otherEnvironment = auditLogRow(orgId, {
        projectId,
        eventMetadata: { environment: "prod", secretPath: "/app", secretKey: "A" }
      });
      await store.insertBatch([
        matching,
        otherEnvironment,
        auditLogRow(orgId, { projectId, eventMetadata: { environment: "dev", secretPath: "/other", secretKey: "A" } }),
        auditLogRow(orgId, { eventMetadata: { ...location, secretKey: "A" } })
      ]);

      // Action
      const atLocation = await store.find(readOf({ orgId, projectId, ...location }), PAGE);
      const onPath = await store.find(readOf({ orgId, projectId, secretPath: "/app" }), PAGE);

      // Assert
      expect(atLocation.map((log) => log.id)).toEqual([matching.id]);
      expect(onPath.map((log) => log.id).sort()).toEqual([matching.id, otherEnvironment.id].sort());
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

    test("should hold each PAM grant to its own logs", async () => {
      // Setup
      const { store, orgId } = await setup();
      const account = auditLogRow(orgId, { eventMetadata: { accountId: "a1", folderId: "f1" } });
      const folder = auditLogRow(orgId, { eventMetadata: { folderId: "f1" } });
      const productLevel = auditLogRow(orgId, { eventMetadata: {} });
      await store.insertBatch([account, folder, productLevel]);
      const only = async (matcher: TMetadataScope["anyOf"][number]) =>
        (await store.find(readOf({ orgId }, [{ anyOf: [matcher] }]), PAGE)).map((log) => log.id);

      // Action
      const accountGrant = await only({ kind: "value", key: "accountId", values: ["a1"] });
      const folderGrant = await only({ kind: "value", key: "folderId", values: ["f1"], withoutKeys: ["accountId"] });
      const productAdmin = await only({ kind: "withoutKeys", keys: ["accountId", "folderId"] });

      // Assert
      expect(accountGrant).toEqual([account.id]);
      expect(folderGrant).toEqual([folder.id]);
      expect(productAdmin).toEqual([productLevel.id]);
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

    test("should match an id in an object list and a common name in any case", async () => {
      // Setup
      const { store, orgId } = await setup();
      const inObjects = auditLogRow(orgId, { eventMetadata: { certificates: [{ id: "c1" }, { id: "c2" }] } });
      const byCommonName = auditLogRow(orgId, { eventMetadata: { commonName: "Example.COM" } });
      await store.insertBatch([
        inObjects,
        byCommonName,
        auditLogRow(orgId, { eventMetadata: { certificates: [{ id: "c3" }] } }),
        auditLogRow(orgId, { eventMetadata: { certificates: { id: "c1" } } }),
        auditLogRow(orgId, { eventMetadata: { commonName: "other.example.com" } })
      ]);

      // Action
      const logs = await store.find(
        readOf({ orgId }, [
          {
            anyOf: [
              { kind: "objectList", key: "certificates", field: "id", values: ["c1"] },
              { kind: "caseInsensitiveValue", key: "commonName", value: "example.com" }
            ]
          }
        ]),
        PAGE
      );

      // Assert
      expect(logs.map((log) => log.id).sort()).toEqual([inObjects.id, byCommonName.id].sort());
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

    test("should read every match in batches newest first, breaking equal times by id", async () => {
      // Setup
      const { store, orgId } = await setup();
      const sharedTime = hoursAgo(2);
      const newest = auditLogRow(orgId, { createdAt: hoursAgo(1) });
      const tied = [auditLogRow(orgId, { createdAt: sharedTime }), auditLogRow(orgId, { createdAt: sharedTime })].sort(
        (a, b) => (a.id < b.id ? 1 : -1)
      );
      const oldest = auditLogRow(orgId, { createdAt: hoursAgo(3) });
      await store.insertBatch([oldest, ...tied, newest, auditLogRow(randomUUID())]);
      const batches = store.openBatches(readOf({ orgId }));

      // Action
      const first = await batches.next(2, 10_000);
      const second = await batches.next(2, 10_000);
      const third = await batches.next(2, 10_000);

      // Assert
      expect(first.map((log) => log.id)).toEqual([newest.id, tied[0].id]);
      expect(second.map((log) => log.id)).toEqual([tied[1].id, oldest.id]);
      expect(third).toEqual([]);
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

    test("should count a project's events per day and actor", async () => {
      // Setup
      const { store, orgId, projectId } = await setup();
      const user = { actor: "user", actorMetadata: { userId: "u1" } };
      // Fixed noon timestamps so no day boundary falls between rows of one day; expiring far ahead so a prune
      // running beside this test leaves them.
      const at = (createdAt: string, overrides: Partial<TAuditLogs> = {}) =>
        auditLogRow(orgId, {
          projectId,
          ...user,
          createdAt: new Date(createdAt),
          expiresAt: new Date("2099-01-01T00:00:00.000Z"),
          ...overrides
        });
      await store.insertBatch([
        at("2026-01-10T12:00:00.000Z"),
        at("2026-01-10T13:00:00.000Z"),
        at("2026-01-11T12:00:00.000Z"),
        at("2026-01-12T12:00:00.000Z"),
        at("2026-01-10T12:00:00.000Z", { eventType: EventType.DELETE_SECRET }),
        at("2026-01-10T12:00:00.000Z", { projectId: null })
      ]);

      // Action
      const counts = await store.countProjectEventsByDateAndActor({
        orgId,
        projectId,
        eventTypes: [EventType.CREATE_SECRET],
        startDate: "2026-01-10T00:00:00.000Z",
        endDate: "2026-01-12T00:00:00.000Z"
      });

      // Assert
      expect(
        counts.map((count) => ({ ...count, date: dayOf(count.date) })).sort((a, b) => a.date.localeCompare(b.date))
      ).toEqual([
        { date: "2026-01-10", ...user, count: 2 },
        { date: "2026-01-11", ...user, count: 1 }
      ]);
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
