import { setupIntegration } from "@app/domains/lib/testing/integration";

import { Scan } from "../models/scan";
import { SecretScanningScanStatus } from "../models/secret-scanning-enums";
import {
  buildTransactionStores,
  postgresSecretScanningStoresFixture
} from "../testing/postgres-secret-scanning-stores-fixture";
import { describeScanStoreContract } from "../testing/scan-store-contract";
import { buildScenario } from "../testing/secret-scanning-stores-fixture";
import { waitForBlockedBy } from "../testing/wait-for-blocked";

describe("ScanStore", () => {
  const h = setupIntegration();

  describeScanStoreContract("postgres", () => postgresSecretScanningStoresFixture(h));

  describe("ScanStore.transition", () => {
    test("should let only the worker win when the reaper gives up on a scan it is completing", async () => {
      // Setup
      const fixture = await postgresSecretScanningStoresFixture(h);
      const { scanStore } = fixture.stores;
      const { id } = await buildScenario(fixture).scan({ status: SecretScanningScanStatus.Scanning });
      const stuck = (await scanStore.findById(id))!;
      const worker = await h.db.transaction();
      const isCompleted = await buildTransactionStores(worker).scanStore.transition(id, Scan.complete());

      // Action
      const reaping = scanStore.transition(id, Scan.fail(stuck.giveUp()));
      await waitForBlockedBy(h.db, worker);
      await worker.commit();
      const isReaped = await reaping;

      // Assert
      expect([isCompleted, isReaped]).toEqual([true, false]);
      expect(await scanStore.findById(id)).toMatchObject({
        status: SecretScanningScanStatus.Completed,
        statusMessage: null
      });
    });
  });
});
