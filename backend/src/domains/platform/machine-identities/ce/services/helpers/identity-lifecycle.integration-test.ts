import { TableName } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { AlertingModule } from "@app/domains/platform/alerting/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";

import { buildStores } from "../../data-access/build-stores";
import { IdentityStore } from "../../data-access/identity-store";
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
      return { ...buildStores(singleStoreConnection(trx)), identityStore, locks };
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
    const accessTokenService = buildAccessTokenService({
      ...buildStores(singleStoreConnection(h.db)),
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

  const insertAlert = async (identityId: string, orgId: string) => {
    const [alert] = await h
      .db(TableName.Alert)
      .insert({
        name: "auth failures",
        resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
        resourceId: identityId,
        eventType: "identity.authentication.failed",
        triggerType: "event",
        orgId,
        createdByActorType: "user"
      })
      .returning("id");
    return alert.id as string;
  };

  // The home org's alert posts to a channel, and a second org watches the same identity: a hard delete reaps both
  // orgs' alerts and leaves no channel behind.
  const seed = async () => {
    const org = await h.factories.organization();
    const otherOrg = await h.factories.organization();
    const identity = Identity.create({ name: "ci-bot", orgId: org.id });
    await new IdentityStore(singleStoreConnection(h.db)).insert(identity);
    const alertId = await insertAlert(identity.id, org.id);
    await insertAlert(identity.id, otherOrg.id);
    const [channel] = await h
      .db(TableName.AlertChannel)
      .insert({
        name: "auth failures email",
        channelType: "email",
        encryptedConfig: Buffer.from("config"),
        orgId: org.id,
        createdByActorType: "user"
      })
      .returning("id");
    await h.db(TableName.AlertChannelMembership).insert({ alertId, channelId: channel.id });
    return { identity, alertId, channelId: channel.id as string };
  };

  const state = async ({ identity, alertId, channelId }: Awaited<ReturnType<typeof seed>>) => ({
    identity: await h.db(TableName.Identity).where({ id: identity.id }).first(),
    alerts: await h.db(TableName.Alert).where({ resourceId: identity.id }),
    channels: await h.db(TableName.AlertChannel).where({ id: channelId }),
    channelMemberships: await h.db(TableName.AlertChannelMembership).where({ alertId }),
    revocations: await h.db(TableName.IdentityAccessTokenRevocation).where({ identityId: identity.id })
  });

  test("deletes the row, reaps every org's alerts with their channels and writes the revocation marker together", async () => {
    const seeded = await seed();
    const { identity } = seeded;
    const { lifecycle, bumpVersion } = build();

    await lifecycle.delete({ identity, meterOrgId: identity.orgId });

    const after = await state(seeded);
    expect(after.identity).toBeUndefined();
    expect(after.alerts).toHaveLength(0);
    expect(after.channels).toHaveLength(0);
    expect(after.channelMemberships).toHaveLength(0);
    expect(after.revocations).toHaveLength(1);
    expect(bumpVersion).toHaveBeenCalledWith(identity.id);
  });

  test("a failed row delete rolls back the revocation marker and the alert reap", async () => {
    const seeded = await seed();
    const { identity } = seeded;
    const { lifecycle, bumpVersion } = build({ failRowDelete: true });

    await expect(lifecycle.delete({ identity, meterOrgId: identity.orgId })).rejects.toThrow("row delete failed");

    const after = await state(seeded);
    expect(after.identity).toBeDefined();
    expect(after.alerts).toHaveLength(2);
    expect(after.channels).toHaveLength(1);
    expect(after.revocations).toHaveLength(0);
    expect(bumpVersion).not.toHaveBeenCalled();
  });
});
