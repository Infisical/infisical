import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner, TTransaction } from "@app/domains/lib/transactions";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionKmipServerActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ResourceAuthMethodType, TResourceRef } from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";

import { buildPostgresKmipStores } from "../../testing/postgres-kmip-stores";
import { KmipServerService } from "./service";

describe("KmipServerService.createKmipServer", () => {
  const h = setupIntegration();

  test("should keep neither the server nor its auth method when the bind fails", async () => {
    // Setup
    const { transactionRunner, kmipServerStore, kmipServerCertificateStore } = buildPostgresKmipStores(h.db);
    const bindingRows = new TransactionRunner(h.db, (trx) => ({
      insertBinding: (kmipServerId: string) =>
        trx(TableName.ResourceAuthMethod).insert({ kmipServerId, method: ResourceAuthMethodType.Token })
    }));
    const resourceAuthMethodService = new FakeResourceAuthMethodService();
    const fakeWithin = resourceAuthMethodService.within.bind(resourceAuthMethodService);
    let boundServerId: string | undefined;
    // The binding's foreign key only accepts a server inserted on this same transaction.
    resourceAuthMethodService.within = (tx?: TTransaction) => ({
      ...fakeWithin(),
      bind: async ({ resource }: { resource: TResourceRef }) => {
        await bindingRows.within(tx!).run(({ stores }) => stores.insertBinding(resource.id));
        boundServerId = resource.id;
        throw new Error("bind failed");
      }
    });
    const orgPermissionService = new FakeOrgPermissionService();
    orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({
        rules: [{ action: Object.values(OrgPermissionKmipServerActions), subject: OrgPermissionSubjects.KmipServer }],
        usesNewPrivilegeSystem: true
      }) as never;
    const service = new KmipServerService(
      transactionRunner,
      kmipServerStore,
      kmipServerCertificateStore,
      orgPermissionService,
      resourceAuthMethodService,
      new FakeLicenseService(),
      new FakeKmsCore().kmsDataKeyService,
      { getOrgCas: vi.fn() }
    );
    const { id: orgId } = await h.factories.organization();

    // Action
    const result = service.createKmipServer({
      actor: actorContext({ principal: userPrincipal(), org: actorOrg({ id: orgId }) }),
      name: "edge",
      hostnamesOrIps: "kmip.example.com",
      authMethod: { method: ResourceAuthMethodType.Token }
    });

    // Assert
    await expect(result).rejects.toThrow("bind failed");
    expect(boundServerId).toBeDefined();
    expect(await h.db(TableName.KmipServer).where({ orgId })).toHaveLength(0);
    expect(await h.db(TableName.ResourceAuthMethod).where({ kmipServerId: boundServerId })).toHaveLength(0);
  });
});
