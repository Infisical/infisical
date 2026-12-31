import { randomUUID } from "node:crypto";

import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import type { ProjectPermission } from "@app/domains/platform/projects/ce/module";

import { SecretScanningFindingStatus } from "../../models/secret-scanning-enums";
import {
  buildStores,
  buildTransactionStores,
  postgresSecretScanningStoresFixture
} from "../../testing/postgres-secret-scanning-stores-fixture";
import { buildScenario } from "../../testing/secret-scanning-stores-fixture";
import { waitForBlockedBy } from "../../testing/wait-for-blocked";
import type { TSecretScanningStores } from "../dependencies";
import { FindingsService } from "./service";

describe("FindingsService.updateFinding on Postgres", () => {
  const h = setupIntegration();

  // The router counts a finding as closed from the previous status, so both seeing "unresolved" would count it twice.
  test("should report the status the other update left when two change a finding at once", async () => {
    // Setup
    const fixture = await postgresSecretScanningStoresFixture(h);
    const given = buildScenario(fixture);
    const project = await fixture.newProject();
    const userId = await fixture.newUserId();
    const { id: dataSourceId } = await given.dataSource({ project });
    const { id: resourceId } = await given.resource({ dataSourceId });
    const finding = await given.locatedFinding(await given.scan({ resourceId }));
    const service = new FindingsService(
      buildStores(poolStoreConnection(h.db, () => h.db)).findingStore,
      new TransactionRunner<TSecretScanningStores>(h.db, buildTransactionStores),
      { getSecretScanningPermission: async () => ({ assert: () => {} }) as unknown as ProjectPermission },
      new FakeLicenseService().setPlan(project.orgId, { secretScanning: true })
    );
    const actor = actorContext({
      principal: userPrincipal({ id: userId, username: `user-${randomUUID()}` }),
      org: actorOrg({ id: project.orgId })
    });
    const holder = await h.db.transaction();

    // Action
    let result: Awaited<ReturnType<FindingsService["updateFinding"]>>;
    try {
      const { findingStore } = buildTransactionStores(holder);
      await findingStore.findByIdOrLocationIdForUpdate(finding.id);
      await findingStore.saveTriage([finding.id], { status: SecretScanningFindingStatus.Ignore });
      const waiting = service.updateFinding({
        actor,
        findingId: finding.id,
        status: SecretScanningFindingStatus.Resolved
      });
      await waitForBlockedBy(h.db, holder);
      await holder.commit();
      result = await waiting;
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
    }

    // Assert
    expect(result).toMatchObject({
      previousStatus: SecretScanningFindingStatus.Ignore,
      finding: { id: finding.id, status: SecretScanningFindingStatus.Resolved, triagedByUserId: userId }
    });
  });
});
