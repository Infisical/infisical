import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { DataSource } from "../models/data-source";
import { ScanConfig } from "../models/scan-config";
import {
  SecretScanningDataSource,
  SecretScanningFindingStatus,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import { TSecretScanningStores } from "../services/dependencies";
import { failureOf } from "./failure-of";
import { buildDataSourceRecord, buildLocationRow } from "./row-fixtures";
import { buildScenario, TSecretScanningStoresFixture } from "./secret-scanning-stores-fixture";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

export const describeDataSourceStoreContract = (name: string, setup: () => Promise<TSecretScanningStoresFixture>) => {
  describe(`DataSourceStore contract: ${name}`, () => {
    const setupScenario = async () => {
      const fixture = await setup();
      return { ...fixture, dataSourceStore: fixture.stores.dataSourceStore, given: buildScenario(fixture) };
    };

    describe("DataSourceStore.insert", () => {
      test("should save a data source that every single lookup finds", async () => {
        // Setup
        const { dataSourceStore, newProject, newConnectionId } = await setupScenario();
        const { projectId, orgId } = await newProject();
        const connectionId = await newConnectionId(orgId);
        const externalId = randomUUID();
        const encryptedCredentials = Buffer.from("secret");
        const record = buildDataSourceRecord({ projectId, connectionId, externalId, encryptedCredentials });

        // Action
        const saved = await dataSourceStore.insert(DataSource.restore(record));

        // Assert
        const { createdAt, updatedAt, ...columns } = record;
        const found = await Promise.all([
          dataSourceStore.findById(record.id),
          dataSourceStore.findByIdAndType({ id: record.id, type: record.type }),
          dataSourceStore.findByName({ projectId, name: record.name }),
          dataSourceStore.findByConnectionId(connectionId),
          dataSourceStore.findByGitHubInstallationId(externalId)
        ]);
        expect(saved.toJSON()).toMatchObject(columns);
        expect(found).toEqual([saved, saved, saved, saved, saved]);
      });

      test("should refuse a name the project already uses", async () => {
        // Setup
        const { dataSourceStore, given, newProject, newConnectionId } = await setupScenario();
        const taken = await given.dataSource();
        const connectionId = await newConnectionId((await newProject()).orgId);
        const next = DataSource.restore({ ...taken, id: randomUUID(), connectionId });

        // Action
        const inserting = dataSourceStore.insert(next);

        // Assert
        await expect(inserting).rejects.toEqual(DataSource.nameTaken(taken));
      });

      test("should refuse an ID that is already used", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const existing = await given.dataSource();
        const next = DataSource.restore({ ...existing, name: "another-name" });

        // Action
        const inserting = dataSourceStore.insert(next);

        // Assert
        await expect(inserting).rejects.toThrow();
        expect((await dataSourceStore.findById(existing.id))?.name).toBe(existing.name);
      });
    });

    describe("DataSourceStore lookups", () => {
      test("should fail on an ID that is no UUID", async () => {
        // Setup
        const { dataSourceStore } = await setupScenario();
        const id = "not-a-uuid";

        // Action
        const lookups = await Promise.allSettled([
          dataSourceStore.findById(id),
          dataSourceStore.findByIdAndType({ id, type: SecretScanningDataSource.GitHub }),
          dataSourceStore.findByConnectionId(id),
          dataSourceStore.listByIds({ projectId: randomUUID(), ids: [id] }),
          dataSourceStore.findNamesInOrg({ orgId: id, ids: [randomUUID()] }),
          dataSourceStore.markDisconnected(id),
          dataSourceStore.deleteById(id)
        ]);

        // Assert
        expect(lookups.map(failureOf)).toEqual(lookups.map(() => expect.any(DatabaseError) as DatabaseError));
      });

      test("should leave out a data source with no connection", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const { id, type, projectId, name: sourceName } = await given.dataSource({ connectionId: null });

        // Action
        const found = await Promise.all([
          dataSourceStore.findById(id),
          dataSourceStore.findByIdAndType({ id, type }),
          dataSourceStore.findByName({ projectId, name: sourceName })
        ]);

        // Assert
        expect(found).toEqual([null, null, null]);
        expect(await dataSourceStore.listByProjectId({ projectId })).toEqual([]);
        expect(await dataSourceStore.listWithDetailsByProjectId({ projectId })).toEqual([]);
      });

      test("should not find a data source by another provider's type", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const { id } = await given.dataSource({ type: SecretScanningDataSource.GitHub });

        // Action
        const found = await dataSourceStore.findByIdAndType({ id, type: SecretScanningDataSource.GitLab });

        // Assert
        expect(found).toBeNull();
      });

      test("should find an installation only on a GitHub data source", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const externalId = randomUUID();
        await given.dataSource({ type: SecretScanningDataSource.GitLab, externalId });

        // Action
        const found = await dataSourceStore.findByGitHubInstallationId(externalId);

        // Assert
        expect(found).toBeNull();
      });
    });

    describe("DataSourceStore.listByProjectId", () => {
      test("should list only the project's data sources of the type", async () => {
        // Setup
        const { dataSourceStore, given, newProject } = await setupScenario();
        const project = await newProject();
        const gitHub = await given.dataSource({ project });
        const gitLab = await given.dataSource({ project, type: SecretScanningDataSource.GitLab });
        await given.dataSource({ type: SecretScanningDataSource.GitLab });

        // Action
        const [all, gitLabOnly] = await Promise.all([
          dataSourceStore.listByProjectId({ projectId: project.projectId }),
          dataSourceStore.listByProjectId({ projectId: project.projectId, type: SecretScanningDataSource.GitLab })
        ]);

        // Assert
        expect(new Set(all.map(({ id }) => id))).toEqual(new Set([gitHub.id, gitLab.id]));
        expect(gitLabOnly.map(({ id }) => id)).toEqual([gitLab.id]);
      });
    });

    describe("DataSourceStore.listWithDetailsByProjectId", () => {
      test("should report no scan and no finding count when nothing was scanned", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const { id: dataSourceId, projectId } = await given.dataSource();
        await given.resource({ dataSourceId });

        // Action
        const [{ details }] = await dataSourceStore.listWithDetailsByProjectId({ projectId });

        // Assert
        expect(details).toEqual({
          lastScannedAt: null,
          lastScanStatus: null,
          lastScanStatusMessage: null,
          unresolvedFindings: null,
          resourceCount: 1
        });
      });

      test("should take the status from the newest scan and the time from the last one that started", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const { id: dataSourceId, projectId } = await given.dataSource();
        const resourceId = (await given.resource({ dataSourceId })).id;
        const startedAt = hoursAgo(2);
        await given.scan({ resourceId, createdAt: hoursAgo(3), startedAt, status: SecretScanningScanStatus.Failed });
        await given.scan({ resourceId, createdAt: hoursAgo(1), status: SecretScanningScanStatus.Queued });

        // Action
        const [{ details }] = await dataSourceStore.listWithDetailsByProjectId({ projectId });

        // Assert
        expect(details).toMatchObject({ lastScannedAt: startedAt, lastScanStatus: SecretScanningScanStatus.Queued });
      });

      test("should count a finding once per data source, and one with no locations where it names", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const { id: dataSourceId, projectId } = await given.dataSource();
        const [first, second] = [
          await given.scan({ resourceId: (await given.resource({ dataSourceId })).id }),
          await given.scan({ resourceId: (await given.resource({ dataSourceId })).id })
        ];
        const shared = await given.locatedFinding(first);
        await given.location(second, shared.id);
        await given.finding(first);
        await given.locatedFinding(first, { status: SecretScanningFindingStatus.Resolved });

        // Action
        const [{ details }] = await dataSourceStore.listWithDetailsByProjectId({ projectId });

        // Assert
        expect(details).toMatchObject({ unresolvedFindings: 2, resourceCount: 2 });
      });
    });

    describe("DataSourceStore.listByIds", () => {
      test("should list only the project's own data sources", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const own = await given.dataSource();
        const other = await given.dataSource();

        // Action
        const listed = await dataSourceStore.listByIds({ projectId: own.projectId, ids: [own.id, other.id] });

        // Assert
        expect(listed.map(({ id }) => id)).toEqual([own.id]);
        expect(await dataSourceStore.listByIds({ projectId: own.projectId, ids: [] })).toEqual([]);
      });
    });

    describe("DataSourceStore.findNamesInOrg", () => {
      test("should name only the org's data sources", async () => {
        // Setup
        const { dataSourceStore, given, newProject } = await setupScenario();
        const project = await newProject();
        const own = await given.dataSource({ project });
        const other = await given.dataSource();

        // Action
        const names = await dataSourceStore.findNamesInOrg({ orgId: project.orgId, ids: [own.id, other.id] });

        // Assert
        expect(names).toEqual(new Map([[own.id, own.name]]));
      });
    });

    describe("DataSourceStore.saveSettings", () => {
      test("should write only the changes and keep what was changed since the data source was read", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const stale = DataSource.restore(await given.dataSource({ description: "old" }));
        await dataSourceStore.markDisconnected(stale.id);

        // Action
        const saved = await dataSourceStore.saveSettings(stale, {
          name: "renamed",
          description: undefined,
          encryptedCredentials: null
        });

        // Assert
        expect(saved).toMatchObject({ name: "renamed", description: "old", isDisconnected: true });
        expect(await dataSourceStore.findById(stale.id)).toEqual(saved);
      });

      test("should refuse a name another data source of the project uses", async () => {
        // Setup
        const { dataSourceStore, given, newProject } = await setupScenario();
        const project = await newProject();
        const taken = await given.dataSource({ project });
        const dataSource = DataSource.restore(await given.dataSource({ project }));

        // Action
        const saving = dataSourceStore.saveSettings(dataSource, { name: taken.name });

        // Assert
        await expect(saving).rejects.toThrow(RuleViolationError);
        await expect(saving).rejects.toEqual(DataSource.nameTaken(taken));
      });

      test("should save other changes when the name it was read with was given to another data source since", async () => {
        // Setup
        const { dataSourceStore, given, newProject } = await setupScenario();
        const project = await newProject();
        const [record, other] = [await given.dataSource({ project }), await given.dataSource({ project })];
        const stale = DataSource.restore({ ...record, name: other.name });

        // Action
        const saved = await dataSourceStore.saveSettings(stale, { description: "changed" });

        // Assert
        expect(saved).toMatchObject({ name: record.name, description: "changed" });
      });

      test("should return null when the data source is gone", async () => {
        // Setup
        const { dataSourceStore, newProject } = await setupScenario();
        const { projectId } = await newProject();
        const gone = DataSource.restore(buildDataSourceRecord({ projectId, connectionId: null }));

        // Action
        const saved = await dataSourceStore.saveSettings(gone, { name: "renamed" });

        // Assert
        expect(saved).toBeNull();
      });

      test("should fail when no change is given, even when the data source is gone", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const record = await given.dataSource();
        const [dataSource, gone] = [DataSource.restore(record), DataSource.restore({ ...record, id: randomUUID() })];

        // Action
        const saves = await Promise.allSettled([
          dataSourceStore.saveSettings(dataSource, { name: undefined }),
          dataSourceStore.saveSettings(gone, { name: undefined })
        ]);

        // Assert
        expect(saves.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
      });
    });

    describe("DataSourceStore.saveCredentials", () => {
      test("should replace the credentials", async () => {
        // Setup
        const { dataSourceStore, given } = await setupScenario();
        const { id: dataSourceId } = await given.dataSource();
        const encryptedCredentials = Buffer.from("next");

        // Action
        await dataSourceStore.saveCredentials({ dataSourceId, encryptedCredentials });

        // Assert
        expect((await dataSourceStore.findById(dataSourceId))?.encryptedCredentials).toEqual(encryptedCredentials);
      });

      test("should throw when the data source is gone", async () => {
        // Setup
        const { dataSourceStore } = await setupScenario();

        // Action
        const saving = dataSourceStore.saveCredentials({
          dataSourceId: randomUUID(),
          encryptedCredentials: Buffer.from("next")
        });

        // Assert
        await expect(saving).rejects.toThrow("no longer exists");
      });
    });

    describe("DataSourceStore.deleteById", () => {
      test("should take its resources, scans and the findings still pointing at them with it", async () => {
        // Setup
        const { stores, dataSourceStore, given } = await setupScenario();
        const { id: dataSourceId } = await given.dataSource();
        const resourceId = (await given.resource({ dataSourceId })).id;
        const scan = await given.scan({ resourceId });
        const finding = await given.locatedFinding(scan);

        // Action
        await dataSourceStore.deleteById(dataSourceId);

        // Assert
        const left = await Promise.all([
          dataSourceStore.findById(dataSourceId),
          stores.resourceStore.findById(resourceId),
          stores.scanStore.findById(scan.id),
          stores.findingStore.findByIdWithDetails(finding.id)
        ]);
        expect(left).toEqual([null, null, null, null]);
      });

      test("should keep every row, also what scans saved since the batches, when a later step fails", async () => {
        // Setup
        const { stores, inTransaction, given } = await setupScenario();
        const { id: dataSourceId, projectId } = await given.dataSource();
        const scan = await given.scan({ resourceId: (await given.resource({ dataSourceId })).id });
        const scope = { projectId, dataSourceId };
        await given.locatedFinding(scan);
        await stores.scanConfigStore.save(ScanConfig.create({ projectId, content: "[extend]" }));
        await inTransaction(({ findingStore }) => findingStore.detachResourcesBatch(scope, 10));
        const { scannedLocations } = await inTransaction(({ findingStore }) =>
          findingStore.persistLocations({
            projectId,
            resourceId: scan.resourceId,
            scanId: scan.id,
            rows: [buildLocationRow(), buildLocationRow()]
          })
        );
        const readEveryTable = async (from: TSecretScanningStores) => ({
          dataSource: await from.dataSourceStore.findById(dataSourceId),
          resources: await from.resourceStore.listByDataSourceId(dataSourceId),
          scans: await from.scanStore.listByDataSourceId(dataSourceId),
          findings: await Promise.all(scannedLocations.map(({ id }) => from.findingStore.findByIdWithDetails(id))),
          locations: await Promise.all(
            scannedLocations.map(({ id: findingId }) =>
              from.findingStore.listLocations({ findingId, offset: 0, limit: 10 })
            )
          ),
          scanConfig: await from.scanConfigStore.findByProjectId(projectId)
        });
        const before = await readEveryTable(stores);

        // Action
        const deleting = inTransaction(async (transactionStores) => {
          await transactionStores.findingStore.detachResources(scope);
          await transactionStores.dataSourceStore.deleteById(dataSourceId);
          await transactionStores.scanConfigStore.save(ScanConfig.create({ projectId, content: null }));
          expect(await readEveryTable(transactionStores)).toMatchObject({
            dataSource: null,
            resources: [],
            scans: [],
            findings: [null, null],
            locations: [{ totalCount: 0 }, { totalCount: 0 }],
            scanConfig: { content: null }
          });
          throw new Error("the last step failed");
        });

        // Assert
        await expect(deleting).rejects.toThrow("the last step failed");
        expect(before).toMatchObject({ scans: [{ id: scan.id }], locations: [{ totalCount: 1 }, { totalCount: 1 }] });
        expect(await readEveryTable(stores)).toEqual(before);
      });
    });
  });
};
