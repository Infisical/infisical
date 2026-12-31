import { randomUUID } from "node:crypto";

import { OrderByDirection } from "@app/lib/types";

import { DataSource } from "../models/data-source";
import { Resource } from "../models/resource";
import { Scan } from "../models/scan";
import { ScanConfig } from "../models/scan-config";
import {
  SecretScanningFindingOrderBy,
  SecretScanningFindingStatus,
  SecretScanningScanTrigger
} from "../models/secret-scanning-enums";
import { TSecretScanningStores } from "../services/dependencies";
import { buildInMemorySecretScanningStores } from "./in-memory-secret-scanning-stores";
import {
  buildDataSourceRecord,
  buildFindingRecord,
  buildLocationRow,
  buildResourceRecord,
  buildScanRecord
} from "./row-fixtures";

const REFUSAL = "use the stores the transaction runner gives";

describe("buildInMemorySecretScanningStores", () => {
  const setup = () => {
    const { state, transactionRunner, ...stores } = buildInMemorySecretScanningStores();
    const project = { projectId: randomUUID(), orgId: randomUUID() };
    state.seedProject(project);
    const dataSource = buildDataSourceRecord({ projectId: project.projectId, connectionId: randomUUID() });
    const resource = buildResourceRecord({ dataSourceId: dataSource.id });
    const scan = buildScanRecord({ resourceId: resource.id });
    const finding = buildFindingRecord({ resourceId: resource.id, scanId: scan.id });
    state.insertDataSource(dataSource);
    state.insertResources([resource]);
    state.insertScans([scan]);
    state.insertFindings([finding]);
    const createScan = () => Scan.createFull({ resourceId: resource.id, trigger: SecretScanningScanTrigger.Manual });
    return { state, transactionRunner, stores, ...project, dataSource, resource, scan, finding, createScan };
  };

  const everyWrite = ({
    projectId,
    dataSource,
    resource,
    scan,
    finding,
    createScan
  }: ReturnType<typeof setup>): [string, (stores: TSecretScanningStores) => Promise<unknown>][] => {
    const encryptedCredentials = Buffer.from("credentials");
    return [
      [
        "DataSourceStore.insert",
        ({ dataSourceStore }) =>
          dataSourceStore.insert(DataSource.restore(buildDataSourceRecord({ projectId, connectionId: randomUUID() })))
      ],
      [
        "DataSourceStore.saveSettings",
        ({ dataSourceStore }) => dataSourceStore.saveSettings(DataSource.restore(dataSource), { name: "renamed" })
      ],
      [
        "DataSourceStore.saveCredentials",
        ({ dataSourceStore }) => dataSourceStore.saveCredentials({ dataSourceId: dataSource.id, encryptedCredentials })
      ],
      ["DataSourceStore.markDisconnected", ({ dataSourceStore }) => dataSourceStore.markDisconnected(dataSource.id)],
      ["DataSourceStore.deleteById", ({ dataSourceStore }) => dataSourceStore.deleteById(dataSource.id)],
      ["ResourceStore.upsertMany", ({ resourceStore }) => resourceStore.upsertMany([Resource.restore(resource)])],
      ["ResourceStore.saveName", ({ resourceStore }) => resourceStore.saveName(Resource.restore(resource))],
      ["ResourceStore.deleteById", ({ resourceStore }) => resourceStore.deleteById(resource.id)],
      ["ScanStore.insertMany", ({ scanStore }) => scanStore.insertMany([createScan()])],
      ["ScanStore.transition", ({ scanStore }) => scanStore.transition(scan.id, Scan.start({ trackProgress: true }))],
      [
        "FindingStore.saveTriage",
        ({ findingStore }) => findingStore.saveTriage([finding.id], { status: SecretScanningFindingStatus.Ignore })
      ],
      [
        "ScanConfigStore.save",
        ({ scanConfigStore }) => scanConfigStore.save(ScanConfig.create({ projectId, content: null }))
      ]
    ];
  };

  test("should refuse every write through the outer stores inside a run, and leave the rows alone", async () => {
    // Setup
    const scenario = setup();
    const { state, stores, transactionRunner } = scenario;
    const writes = everyWrite(scenario);
    const before = state.snapshot();

    // Action
    const refusals = await transactionRunner.run(async () =>
      Promise.all(
        writes.map(async ([name, write]) => {
          const message = await write(stores).then(
            () => "no refusal",
            (error: Error) => error.message
          );
          return [name, message.includes(REFUSAL)];
        })
      )
    );

    // Assert
    expect(refusals).toEqual(writes.map(([name]) => [name, true]));
    expect(state.snapshot()).toEqual(before);
  });

  test("should let the outer stores write while an independent call is inside a run", async () => {
    // Setup
    const { stores, transactionRunner, createScan, dataSource } = setup();
    let finishRun!: () => void;
    const isFinished = new Promise<void>((resolve) => {
      finishRun = resolve;
    });

    // Action
    const running = transactionRunner.run(async ({ stores: runStores }) => {
      await isFinished;
      await runStores.scanStore.insertMany([createScan()]);
    });
    await stores.scanStore.insertMany([createScan()]);
    finishRun();
    await running;

    // Assert
    expect(await stores.scanStore.listByDataSourceId(dataSource.id)).toHaveLength(3);
  });

  test("should let afterCommit hooks, also a joined run's, and work the run didn't wait for write", async () => {
    // Setup
    const { stores, transactionRunner, createScan, dataSource } = setup();
    const save = async () => void (await stores.scanStore.insertMany([createScan()]));
    let detached = Promise.resolve();

    // Action
    await transactionRunner.run(async ({ tx }) => {
      tx.afterCommit(save);
      await transactionRunner.within(tx).run(async ({ tx: joined }) => joined.afterCommit(save));
      detached = new Promise<void>((resolve) => {
        setImmediate(resolve);
      }).then(save);
    });
    await detached;

    // Assert
    expect(await stores.scanStore.listByDataSourceId(dataSource.id)).toHaveLength(4);
  });

  test("should refuse the outer stores in a joined run, and in the run after it", async () => {
    // Setup
    const { stores, transactionRunner, createScan } = setup();
    const save = () => stores.scanStore.insertMany([createScan()]);

    // Action
    const results = await transactionRunner.run(async ({ tx }) => {
      const joined = await transactionRunner.within(tx).run(async () => Promise.allSettled([save()]));
      return [...joined, ...(await Promise.allSettled([save()]))];
    });

    // Assert
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  });

  test("should let the run's own stores lock and write, and roll them back together", async () => {
    // Setup
    const { state, transactionRunner, projectId, resource, scan } = setup();
    const before = state.snapshot();

    // Action
    const running = transactionRunner.run(async ({ stores }) => {
      const { scannedLocations } = await stores.findingStore.persistLocations({
        projectId,
        resourceId: resource.id,
        scanId: scan.id,
        rows: [buildLocationRow()]
      });
      expect(scannedLocations).toHaveLength(1);
      await stores.resourceStore.deleteById(resource.id);
      throw new Error("the last step failed");
    });

    // Assert
    await expect(running).rejects.toThrow("the last step failed");
    expect(state.snapshot()).toEqual(before);
  });

  test("should order findings by author when one has null details", async () => {
    // Setup
    const { state, stores, projectId, resource, scan, finding } = setup();
    const unreadable = buildFindingRecord({ resourceId: resource.id, scanId: scan.id, details: null });
    state.insertFindings([unreadable]);
    const orderBy = SecretScanningFindingOrderBy.Author;

    // Action
    const { findings } = await stores.findingStore.searchByProjectId({
      projectId,
      filter: { orderBy, orderDirection: OrderByDirection.ASC, offset: 0, limit: 10 }
    });

    // Assert
    expect(findings.map(({ id }) => id)).toEqual([finding.id, unreadable.id]);
  });
});
