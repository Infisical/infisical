import { randomUUID } from "node:crypto";

import { DatabaseError } from "@app/lib/errors";
import { OrderByDirection } from "@app/lib/types";

import { Resource } from "../models/resource";
import {
  SecretScanningFindingStatus,
  SecretScanningResourceOrderBy,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import { TResourceFilter } from "../services/dependencies";
import { failureOf } from "./failure-of";
import { buildResourceRecord } from "./row-fixtures";
import { buildScenario, TSecretScanningStoresFixture } from "./secret-scanning-stores-fixture";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

const filterOf = (overrides: Partial<TResourceFilter> = {}): TResourceFilter => ({
  orderBy: SecretScanningResourceOrderBy.Name,
  orderDirection: OrderByDirection.ASC,
  offset: 0,
  limit: 50,
  ...overrides
});

export const describeResourceStoreContract = (name: string, setup: () => Promise<TSecretScanningStoresFixture>) => {
  describe(`ResourceStore contract: ${name}`, () => {
    const setupScenario = async () => {
      const fixture = await setup();
      const given = buildScenario(fixture);
      const { id: dataSourceId } = await given.dataSource();
      return { ...fixture, resourceStore: fixture.stores.resourceStore, given, dataSourceId };
    };

    describe("ResourceStore.upsertMany", () => {
      test("should insert new resources and only rename the ones the data source has", async () => {
        // Setup
        const { resourceStore, given, dataSourceId } = await setupScenario();
        const existing = await given.resource({ dataSourceId });
        const renamed = Resource.create({ dataSourceId, externalId: existing.externalId, name: "acme/renamed" });
        const added = Resource.create({ dataSourceId, externalId: "added", name: "acme/added" });

        // Action
        const saved = await resourceStore.upsertMany([renamed, added]);

        // Assert
        expect(saved).toMatchObject([
          { id: existing.id, name: "acme/renamed", createdAt: existing.createdAt },
          { id: added.id, name: "acme/added" }
        ]);
        expect(await resourceStore.listByDataSourceId(dataSourceId)).toHaveLength(2);
      });

      test("should keep the same external ID apart between data sources", async () => {
        // Setup
        const { resourceStore, given, dataSourceId } = await setupScenario();
        const elsewhere = await given.resource();
        const resource = Resource.create({ dataSourceId, externalId: elsewhere.externalId, name: "acme/api" });

        // Action
        await resourceStore.upsertMany([resource]);

        // Assert
        expect((await resourceStore.findById(elsewhere.id))?.name).toBe(elsewhere.name);
        expect((await resourceStore.findById(resource.id))?.name).toBe("acme/api");
      });

      test("should save nothing when a resource is given twice, its ID is used or its data source is missing", async () => {
        // Setup
        const { resourceStore, given, dataSourceId } = await setupScenario();
        const existing = await given.resource({ dataSourceId });
        const added = Resource.create({ dataSourceId, externalId: "added", name: "acme/added" });
        const again = Resource.create({ dataSourceId, externalId: "added", name: "acme/again" });
        const withUsedId = Resource.restore(buildResourceRecord({ dataSourceId, id: existing.id }));
        const orphan = Resource.create({ dataSourceId: randomUUID(), externalId: "orphan", name: "acme/orphan" });

        // Action
        const saves = await Promise.allSettled([
          resourceStore.upsertMany([added, again]),
          resourceStore.upsertMany([added, withUsedId]),
          resourceStore.upsertMany([added, orphan])
        ]);

        // Assert
        expect(saves.map(failureOf)).toEqual(saves.map(() => expect.any(DatabaseError) as DatabaseError));
        expect((await resourceStore.listByDataSourceId(dataSourceId)).map(({ id }) => id)).toEqual([existing.id]);
      });
    });

    describe("ResourceStore lookups", () => {
      test("should fail on an ID that is no UUID", async () => {
        // Setup
        const { resourceStore, dataSourceId } = await setupScenario();
        const id = "not-a-uuid";

        // Action
        const lookups = await Promise.allSettled([
          resourceStore.findById(id),
          resourceStore.findInDataSource({ dataSourceId, id }),
          resourceStore.listByDataSourceId(id),
          resourceStore.searchWithDetails({ dataSourceId: id, filter: filterOf() }),
          resourceStore.deleteById(id)
        ]);

        // Assert
        expect(lookups.map(failureOf)).toEqual(lookups.map(() => expect.any(DatabaseError) as DatabaseError));
      });
    });

    describe("ResourceStore.findInDataSource", () => {
      test("should find a resource by ID or external ID only in its own data source", async () => {
        // Setup
        const { resourceStore, given, dataSourceId } = await setupScenario();
        const { id, externalId } = await given.resource({ dataSourceId });
        const { id: otherDataSourceId } = await given.dataSource();

        // Action
        const found = await Promise.all([
          resourceStore.findInDataSource({ dataSourceId, id }),
          resourceStore.findInDataSource({ dataSourceId, externalId }),
          resourceStore.findInDataSource({ dataSourceId: otherDataSourceId, id }),
          resourceStore.findInDataSource({ dataSourceId: otherDataSourceId, externalId })
        ]);

        // Assert
        expect(found.map((resource) => resource?.id)).toEqual([id, id, undefined, undefined]);
      });
    });

    describe("ResourceStore.listByDataSourceIdForUpdate", () => {
      test("should list the data source's resources in ID order, or the one with the external ID", async () => {
        // Setup
        const { inTransaction, given, dataSourceId } = await setupScenario();
        const resources = [
          await given.resource({ dataSourceId }),
          await given.resource({ dataSourceId }),
          await given.resource({ dataSourceId })
        ];
        await given.resource();

        // Action
        const [all, one] = await inTransaction(async (stores) => [
          await stores.resourceStore.listByDataSourceIdForUpdate({ dataSourceId }),
          await stores.resourceStore.listByDataSourceIdForUpdate({ dataSourceId, externalId: resources[1].externalId })
        ]);

        // Assert
        expect(all.map(({ id }) => id)).toEqual(resources.map(({ id }) => id).sort());
        expect(one.map(({ id }) => id)).toEqual([resources[1].id]);
      });

      test("should refuse to run outside a transaction, where its lock would not hold", async () => {
        // Setup
        const { resourceStore, dataSourceId } = await setupScenario();

        // Action
        const listing = resourceStore.listByDataSourceIdForUpdate({ dataSourceId });

        // Assert
        await expect(listing).rejects.toThrow("must run inside a transaction");
      });
    });

    describe("ResourceStore.saveName", () => {
      test("should save the name, or return null when the resource is gone", async () => {
        // Setup
        const { resourceStore, given, dataSourceId } = await setupScenario();
        const resource = Resource.restore(await given.resource({ dataSourceId }));
        const gone = Resource.restore(buildResourceRecord({ dataSourceId }));

        // Action
        const [saved, missing] = [
          await resourceStore.saveName(resource.rename("acme/renamed")),
          await resourceStore.saveName(gone)
        ];

        // Assert
        expect(saved).toMatchObject({ id: resource.id, name: "acme/renamed" });
        expect(await resourceStore.findById(resource.id)).toEqual(saved);
        expect(missing).toBeNull();
      });
    });

    describe("ResourceStore.deleteById", () => {
      test("should take its scans with it and leave a finding only another resource's scan names", async () => {
        // Setup
        const { stores, resourceStore, given, dataSourceId } = await setupScenario();
        const scan = await given.scan({ resourceId: (await given.resource({ dataSourceId })).id });
        const otherScan = await given.scan({ resourceId: (await given.resource({ dataSourceId })).id });
        const kept = await given.locatedFinding(otherScan, { createdByScanId: scan.id });

        // Action
        await resourceStore.deleteById(scan.resourceId);

        // Assert
        expect(await stores.scanStore.findById(scan.id)).toBeNull();
        expect(await stores.findingStore.findByIdWithDetails(kept.id)).toMatchObject({
          id: kept.id,
          createdByScanId: null
        });
      });
    });

    describe("ResourceStore.searchWithDetails", () => {
      test("should match a part of the name in any case, with wildcards taken as they are", async () => {
        // Setup
        const { resourceStore, given, dataSourceId } = await setupScenario();
        const match = await given.resource({ dataSourceId, name: "acme/Pay_ments" });
        await given.resource({ dataSourceId, name: "acme/payXments" });

        // Action
        const { resources, totalCount } = await resourceStore.searchWithDetails({
          dataSourceId,
          filter: filterOf({ search: "pay_" })
        });

        // Assert
        expect(resources.map(({ id }) => id)).toEqual([match.id]);
        expect(totalCount).toBe(1);
      });

      test("should page by name in any case and count every match", async () => {
        // Setup
        const { resourceStore, given, dataSourceId } = await setupScenario();
        for (const resourceName of ["beta", "Alpha", "Gamma"]) {
          // eslint-disable-next-line no-await-in-loop
          await given.resource({ dataSourceId, name: resourceName });
        }

        // Action
        const { resources, totalCount } = await resourceStore.searchWithDetails({
          dataSourceId,
          filter: filterOf({ offset: 1, limit: 1 })
        });

        // Assert
        expect(resources.map((resource) => resource.name)).toEqual(["beta"]);
        expect(totalCount).toBe(3);
      });

      test("should give the newest scan's status, the last start time and the unresolved findings", async () => {
        // Setup
        const { resourceStore, given, dataSourceId } = await setupScenario();
        const { id: resourceId } = await given.resource({ dataSourceId });
        const lastScannedAt = hoursAgo(2);
        const scan = await given.scan({ resourceId, createdAt: hoursAgo(3), startedAt: lastScannedAt });
        const status = SecretScanningScanStatus.Queued;
        await given.scan({ resourceId, createdAt: hoursAgo(1), status, statusMessage: "waiting" });
        await given.locatedFinding(scan);
        await given.finding(scan);
        await given.locatedFinding(scan, { status: SecretScanningFindingStatus.Ignore });

        // Action
        const { resources } = await resourceStore.searchWithDetails({ dataSourceId, filter: filterOf() });

        // Assert
        expect(resources).toMatchObject([
          {
            id: resourceId,
            lastScanStatus: status,
            lastScanStatusMessage: "waiting",
            lastScannedAt,
            unresolvedFindings: 2
          }
        ]);
      });

      describe("orders", () => {
        // One resource per status, plus unfinished and failed scans with findings. Neither the names nor the order they
        // are saved in follow a sort.
        const seedEveryStatus = async (given: ReturnType<typeof buildScenario>, dataSourceId: string) => {
          const scanned = async (resourceName: string, status: SecretScanningScanStatus, startedAt: Date | null) => {
            const { id: resourceId } = await given.resource({ dataSourceId, name: resourceName });
            return given.scan({ resourceId, status, startedAt });
          };
          await scanned("queued", SecretScanningScanStatus.Queued, null);
          await given.locatedFinding(await scanned("failed", SecretScanningScanStatus.Failed, hoursAgo(2)));
          await scanned("clean", SecretScanningScanStatus.Completed, hoursAgo(4));
          await given.locatedFinding(await scanned("scanning", SecretScanningScanStatus.Scanning, hoursAgo(1)));
          await given.locatedFinding(await scanned("leaking", SecretScanningScanStatus.Completed, hoursAgo(5)));
          await given.resource({ dataSourceId, name: "never-scanned" });
          const leakingMore = await scanned("leaking-more", SecretScanningScanStatus.Completed, hoursAgo(3));
          await given.locatedFinding(leakingMore);
          await given.locatedFinding(leakingMore);
        };

        const setupSearch = async (orderBy: SecretScanningResourceOrderBy) => {
          const { resourceStore, given, dataSourceId } = await setupScenario();
          await seedEveryStatus(given, dataSourceId);
          return async (orderDirection: OrderByDirection) => {
            const { resources } = await resourceStore.searchWithDetails({
              dataSourceId,
              filter: filterOf({ orderBy, orderDirection })
            });
            return resources.map((resource) => resource.name);
          };
        };

        test("should order by status in both directions, with an unfinished last scan ahead of its findings", async () => {
          // Setup
          const search = await setupSearch(SecretScanningResourceOrderBy.Status);

          // Action
          const [ascending, descending] = [await search(OrderByDirection.ASC), await search(OrderByDirection.DESC)];

          // Assert
          const byStatus = ["failed", "leaking-more", "leaking", "scanning", "queued", "never-scanned", "clean"];
          expect(ascending).toEqual(byStatus);
          expect(descending).toEqual([...byStatus].reverse());
        });

        test("should order by last scan with the never started ones last in both directions", async () => {
          // Setup
          const search = await setupSearch(SecretScanningResourceOrderBy.LastScanned);

          // Action
          const [ascending, descending] = [await search(OrderByDirection.ASC), await search(OrderByDirection.DESC)];

          // Assert
          const byStart = ["leaking", "clean", "leaking-more", "failed", "scanning"];
          expect(ascending.slice(0, 5)).toEqual(byStart);
          expect(descending.slice(0, 5)).toEqual([...byStart].reverse());
          expect(new Set(ascending.slice(5))).toEqual(new Set(["queued", "never-scanned"]));
        });
      });
    });
  });
};
