import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";

import { SecretScanningScanStatus, SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import {
  buildTransactionStores,
  postgresSecretScanningStoresFixture
} from "../../testing/postgres-secret-scanning-stores-fixture";
import { buildScenario } from "../../testing/secret-scanning-stores-fixture";
import { waitForBlockedBy } from "../../testing/wait-for-blocked";
import type { TSecretScanningStores } from "../dependencies";
import { ScanQueue } from "./scan-queue";
import { ScanScheduler } from "./scan-scheduler";

describe("ScanScheduler.scheduleFullScans on Postgres", () => {
  const h = setupIntegration();

  const setup = async () => {
    const fixture = await postgresSecretScanningStoresFixture(h);
    const seed = buildScenario(fixture);
    const queue = new FakeQueue();
    const { scanOutcome, providerClients } = buildSecretScanning();
    const scheduler = new ScanScheduler(
      new TransactionRunner<TSecretScanningStores>(h.db, buildTransactionStores),
      fixture.stores.resourceStore,
      fixture.stores.scanStore,
      new ScanQueue(queue),
      scanOutcome,
      providerClients
    );
    const { id: dataSourceId } = await seed.dataSource();

    return {
      seed,
      dataSourceId,
      requestScan: () => scheduler.scheduleFullScans({ dataSourceId, trigger: SecretScanningScanTrigger.Manual }),
      savedScans: () => fixture.stores.scanStore.listByDataSourceId(dataSourceId),
      queuedResourceIds: () => queue.jobs.map(({ data }) => (data as { resourceId: string }).resourceId)
    };
  };

  test("should skip a resource that is being scanned and queue the others", async () => {
    // Setup
    const { seed, dataSourceId, requestScan, savedScans, queuedResourceIds } = await setup();
    const scanning = await seed.resource({ dataSourceId });
    const running = await seed.scan({ resourceId: scanning.id, status: SecretScanningScanStatus.Scanning });
    const idle = [await seed.resource({ dataSourceId }), await seed.resource({ dataSourceId })].map(({ id }) => id);

    // Action
    await requestScan();

    // Assert
    const added = (await savedScans()).filter(({ id }) => id !== running.id);
    expect(added.map(({ resourceId }) => resourceId).sort()).toEqual([...idle].sort());
    expect(queuedResourceIds().sort()).toEqual([...idle].sort());
  });

  test("should queue each resource once when two requests ask at the same time", async () => {
    // Setup
    const { seed, dataSourceId, requestScan, savedScans, queuedResourceIds } = await setup();
    const resourceIds = [await seed.resource({ dataSourceId }), await seed.resource({ dataSourceId })].map(
      ({ id }) => id
    );
    const holder = await h.db.transaction();

    // Action
    try {
      await buildTransactionStores(holder).resourceStore.listByDataSourceIdForUpdate({ dataSourceId });
      const requests = [requestScan(), requestScan()];
      await waitForBlockedBy(h.db, holder);
      await holder.commit();
      await Promise.all(requests);
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
    }

    // Assert
    expect((await savedScans()).map(({ resourceId }) => resourceId).sort()).toEqual([...resourceIds].sort());
    expect(queuedResourceIds().sort()).toEqual([...resourceIds].sort());
  });
});
