import { TableName } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { AlertingModule } from "@app/domains/platform/alerting/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";

import { AccessTokenStore } from "../../data-access/access-token-store";
import { IdentityStore } from "../../data-access/identity-store";
import { RevocationStore } from "../../data-access/revocation-store";
import { Identity } from "../../models/identity";
import { IDENTITY_AUTHENTICATION_RESOURCE_TYPE } from "../../models/identity-events";
import { buildAccessTokenService } from "../../testing/build-access-token-service";
import { TMachineIdentitiesStores } from "../dependencies";
import { IdentityLifecycle } from "./identity-lifecycle";

// The delete joins Alerting's transaction and writes the revocation marker in its own, so this checks on Postgres that
// a failure at the last step takes the marker and the alert reap back with the row.
describe("IdentityLifecycle.delete", () => {
  const h = setupIntegration();

  const build = ({ failRowDelete = false }: { failRowDelete?: boolean } = {}) => {
    const transactionRunner = new TransactionRunner<TMachineIdentitiesStores>(h.db, (trx, locks) => {
      const identityStore = new IdentityStore(singleStoreConnection(trx));
      if (failRowDelete) {
        identityStore.deleteById = async () => {
          throw new Error("row delete failed");
        };
      }
      return {
        identityStore,
        accessTokenStore: new AccessTokenStore(singleStoreConnection(trx)),
        revocationStore: new RevocationStore(singleStoreConnection(trx)),
        locks
      };
    });
    const alerting = new AlertingModule({
      db: h.db,
      keyStore: new InMemoryKeyStore(),
      config: {
        siteUrl: "https://app.infisical.test",
        isCloud: false,
        isDevelopmentMode: false,
        isSecondaryInstance: false,
        allowHttpWebhooks: false,
        allowInternalIpWebhooks: false
      }
    } as never);
    const connection = singleStoreConnection(h.db);
    const accessTokenService = buildAccessTokenService({
      accessTokenStore: new AccessTokenStore(connection),
      revocationStore: new RevocationStore(connection),
      identityStore: new IdentityStore(connection),
      transactionRunner
    });
    const bumpVersion = vi.spyOn(accessTokenService, "bumpRevocationVersion");
    const lifecycle = new IdentityLifecycle({
      transactionRunner,
      membershipService: { within: vi.fn() } as never,
      accessTokenService,
      alertLifecycleService: alerting.alertLifecycleService,
      usageMeteringService: new FakeUsageMeteringService(),
      instanceConfigService: new FakeInstanceConfigService()
    });
    return { lifecycle, bumpVersion };
  };

  const seed = async () => {
    const org = await h.factories.organization();
    const identity = Identity.create({ name: "ci-bot", orgId: org.id });
    await new IdentityStore(singleStoreConnection(h.db)).insert(identity);
    await h.db(TableName.Alert).insert({
      name: "auth failures",
      resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
      resourceId: identity.id,
      eventType: "identity.authentication.failed",
      triggerType: "event",
      orgId: org.id,
      createdByActorType: "user"
    });
    return identity;
  };

  const state = async (identityId: string) => ({
    identity: await h.db(TableName.Identity).where({ id: identityId }).first(),
    alerts: await h.db(TableName.Alert).where({ resourceId: identityId }),
    revocations: await h.db(TableName.IdentityAccessTokenRevocation).where({ identityId })
  });

  test("deletes the row, reaps the alerts and writes the revocation marker together", async () => {
    const identity = await seed();
    const { lifecycle, bumpVersion } = build();

    await lifecycle.delete({ identity, meterOrgId: identity.orgId });

    const after = await state(identity.id);
    expect(after.identity).toBeUndefined();
    expect(after.alerts).toHaveLength(0);
    expect(after.revocations).toHaveLength(1);
    expect(bumpVersion).toHaveBeenCalledWith(identity.id);
  });

  test("a failed row delete rolls back the revocation marker and the alert reap", async () => {
    const identity = await seed();
    const { lifecycle, bumpVersion } = build({ failRowDelete: true });

    await expect(lifecycle.delete({ identity, meterOrgId: identity.orgId })).rejects.toThrow("row delete failed");

    const after = await state(identity.id);
    expect(after.identity).toBeDefined();
    expect(after.alerts).toHaveLength(1);
    expect(after.revocations).toHaveLength(0);
    expect(bumpVersion).not.toHaveBeenCalled();
  });
});
