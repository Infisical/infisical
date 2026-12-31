import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import type { ProjectPermission } from "@app/domains/platform/projects/ce/module";

import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import {
  buildTransactionStores,
  postgresSecretScanningStoresFixture
} from "../../testing/postgres-secret-scanning-stores-fixture";
import { buildFindingRecord, buildLocationRecord } from "../../testing/row-fixtures";
import { buildScenario } from "../../testing/secret-scanning-stores-fixture";
import type { TSecretScanningStores } from "../dependencies";
import { DataSourceAccess } from "../helpers/data-source-access";
import { DataSourcesService } from "./service";

// More than two batches of 1,000.
const FINDING_COUNT = 2_010;

describe("DataSourcesService.deleteDataSource on Postgres", () => {
  const h = setupIntegration();

  // A data source with many findings, the first of which is also found in another data source of the project.
  const setup = async ({ change }: { change?: (stores: TSecretScanningStores) => void } = {}) => {
    const fixture = await postgresSecretScanningStoresFixture(h);
    const { stores } = fixture;
    const seed = buildScenario(fixture);
    const project = await fixture.newProject();
    const bench = buildSecretScanning();
    const permissionService = {
      getSecretScanningPermission: async () => ({ assert: () => {} }) as unknown as ProjectPermission
    };
    const licenseService = new FakeLicenseService().setPlan(project.orgId, { secretScanning: true });
    const runner = new TransactionRunner<TSecretScanningStores>(h.db, buildTransactionStores);
    const service = new DataSourcesService(
      {
        run: (work) =>
          runner.run((context) => {
            change?.(context.stores);
            return work(context);
          }),
        within: (tx) => runner.within(tx)
      },
      stores.dataSourceStore,
      stores.resourceStore,
      new DataSourceAccess(stores.dataSourceStore, permissionService, licenseService),
      permissionService,
      licenseService,
      bench.projectsService,
      bench.connectionAccessService,
      bench.alertLifecycleService,
      bench.webhookCredentialCipher,
      bench.dataSourceMutexCache,
      bench.providerClients
    );

    const dataSource = await seed.dataSource({ project });
    bench.addConnection(SecretScanningDataSource.GitHub, { id: dataSource.connectionId!, orgId: project.orgId });
    const resource = await seed.resource({ dataSourceId: dataSource.id });
    const scan = await seed.scan({ resourceId: resource.id });
    const findings = Array.from({ length: FINDING_COUNT }, () =>
      buildFindingRecord({ resourceId: resource.id, scanId: scan.id })
    );
    await h.db.batchInsert(TableName.SecretScanningFinding, findings, 500);
    await h.db.batchInsert(
      TableName.SecretScanningFindingLocation,
      findings.map(({ id, fingerprint }) =>
        buildLocationRecord({ findingId: id, resourceId: resource.id, scanId: scan.id, fingerprint })
      ),
      500
    );

    const other = await seed.resource({ dataSourceId: (await seed.dataSource({ project })).id });
    const [shared] = findings;
    await seed.location(await seed.scan({ resourceId: other.id }), shared.id);

    return {
      deleteDataSource: () =>
        service.deleteDataSource({
          actor: actorContext({
            principal: userPrincipal({ id: "user-1", username: "user-1" }),
            org: actorOrg({ id: project.orgId })
          }),
          type: dataSource.type,
          dataSourceId: dataSource.id
        }),
      dataSource,
      resource,
      other,
      shared,
      stores,
      remainingFindings: () =>
        h.db(TableName.SecretScanningFinding).whereIn("resourceId", [resource.id, other.id]).select("id", "resourceId")
    };
  };

  test("should delete a data source with more findings than a batch, keeping one found elsewhere", async () => {
    // Setup
    const { deleteDataSource, dataSource, resource, other, shared, stores, remainingFindings } = await setup();

    // Action
    await deleteDataSource();

    // Assert
    expect(await stores.dataSourceStore.findById(dataSource.id)).toBeNull();
    expect(await stores.resourceStore.findById(resource.id)).toBeNull();
    expect(await remainingFindings()).toEqual([{ id: shared.id, resourceId: other.id }]);
  });

  test("should keep the data source when the last step fails, after every batch of findings was detached", async () => {
    // Setup
    const { deleteDataSource, dataSource, resource, other, shared, stores, remainingFindings } = await setup({
      change: ({ dataSourceStore }) => {
        // eslint-disable-next-line no-param-reassign
        dataSourceStore.deleteById = async () => {
          throw new Error("delete failed");
        };
      }
    });

    // Assert
    await expect(deleteDataSource()).rejects.toThrow("delete failed");
    expect(await stores.dataSourceStore.findById(dataSource.id)).not.toBeNull();
    expect(await stores.resourceStore.findById(resource.id)).not.toBeNull();
    expect(await remainingFindings()).toEqual([{ id: shared.id, resourceId: other.id }]);
  });
});
