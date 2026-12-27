import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { KmsCoreModule } from "@app/domains/platform/kms-core/ce/module";
import { rootKeyTestEnv } from "@app/domains/platform/kms-core/ce/testing/root-key-fixture";
import { actorContext, actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";

import { KmipClientCertificateStore } from "../../data-access/kmip-client-certificate-store";
import { KmipClientStore } from "../../data-access/kmip-client-store";
import { KmipServerCertificateStore } from "../../data-access/kmip-server-certificate-store";
import { KmipClient, KmipPermission } from "../../models/kmip-client";
import { KmipOperationService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

describe("KmipOperationService.register", () => {
  const h = setupIntegration();

  // Only Postgres raises the unique violation the refusal is read from.
  test("should refuse a name whose slug the project already has", async () => {
    // Setup
    const tn = await h.newTenant();
    const connection = poolStoreConnection(h.db, () => h.db);
    const { kmsKeyService } = await KmsCoreModule.create({
      db: h.db,
      readKnex: () => h.db,
      env: rootKeyTestEnv(),
      hooks: {},
      isFipsEnabled: () => false,
      skipRotationState: true
    });
    const kmipClientStore = new KmipClientStore(connection);
    const service = new KmipOperationService(
      kmipClientStore,
      new KmipClientCertificateStore(connection),
      new KmipServerCertificateStore(connection),
      kmsKeyService,
      new FakeOrgPermissionService()
    );
    const kmipClient = KmipClient.create({
      projectId: tn.project.id,
      name: "vmware",
      permissions: [KmipPermission.Register]
    });
    await kmipClientStore.insert(kmipClient);
    const input = {
      actor: actorContext({
        principal: { type: ActorType.KMIP_SERVER, id: "server-1" },
        org: actorOrg({ id: tn.org.id })
      }),
      projectId: tn.project.id,
      clientId: kmipClient.id,
      key: Buffer.alloc(32).toString("base64"),
      algorithm: SymmetricKeyAlgorithm.AES_GCM_256
    };
    await service.register({ ...input, name: "my key" });

    // Action
    const result = service.register({ ...input, name: "My Key" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: 'A key with the name "my-key" already exists in this project' })
    );
    expect(await h.db(TableName.KmsKey).where({ projectId: tn.project.id })).toHaveLength(1);
  });
});
