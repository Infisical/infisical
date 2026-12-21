import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TableName, TEventOutbox } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { FakeMembershipService } from "@app/domains/platform/access-control/ce/testing/fake-membership-service";
import { EventResultStatus, EventsModule } from "@app/domains/platform/events/ce/module";
import { FakeInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { InMemoryUserStore } from "@app/domains/platform/user-accounts/ce/testing/in-memory-user-store";

import {
  GATEWAY_OFFLINE_BATCH_SIZE,
  GATEWAY_OFFLINE_EVENT,
  GatewayOfflinePayloadSchema,
  TGatewayOfflinePayload
} from "../../../ce/services/helpers/gateway-events";
import { PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { InstanceRelayCaStore } from "../../data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "../../data-access/org-relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { Gateway } from "../../models/gateway";
import { Relay } from "../../models/relay";
import { TGatewayStores } from "../dependencies";
import { GatewayHealthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const notUsed = async (): Promise<never> => {
  throw new Error("not used by GatewayHealthService");
};

describe("GatewayHealthService on Postgres", () => {
  const h = setupIntegration();

  // The events module is never started, so its queue and cron go unused.
  const build = (serverAdminEmails: string[] = []) => {
    const consumer = `it-gateway-offline-${randomUUID().slice(0, 8)}`;
    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    events.registerConsumer({
      name: consumer,
      dataSchema: GatewayOfflinePayloadSchema,
      subscribesTo: (type) => type === GATEWAY_OFFLINE_EVENT,
      handle: async (received) => received.map((event) => ({ id: event.id, status: EventResultStatus.Delivered }))
    });

    const connection = poolStoreConnection(h.db, () => h.db);
    const gatewayStore = new GatewayStore(connection);
    const transactionRunner = new TransactionRunner<TGatewayStores>(h.db, (trx) => {
      const txConnection = singleStoreConnection(trx);
      return {
        gatewayStore: new GatewayStore(txConnection),
        gatewayPoolStore: new GatewayPoolStore(txConnection),
        orgGatewayCaStore: new OrgGatewayCaStore(txConnection),
        relayStore: new RelayStore(txConnection),
        instanceRelayCaStore: new InstanceRelayCaStore(txConnection),
        orgRelayCaStore: new OrgRelayCaStore(txConnection),
        gatewayLocks: new PostgresGatewayLocks(trx)
      };
    });
    // The org's admins: their accounts in User Accounts and their org rows in Access Control.
    const membershipService = new FakeMembershipService();
    const userStore = new InMemoryUserStore();
    const userService = { listUsersByIds: (userIds: string[]) => userStore.listByIds(userIds) };
    const addOrgAdmin = async (orgId: string) => {
      const row = userStore.add();
      await membershipService.access.seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: row.id },
        status: OrgMembershipStatus.Accepted,
        roles: [{ role: OrgMembershipRole.Admin }]
      });
      return row.id;
    };
    const inAppNotificationService = new FakeInAppNotificationService();

    const mailer = new FakeMailer();
    const relayStore = new RelayStore(connection);

    const service = new GatewayHealthService(
      gatewayStore,
      relayStore,
      transactionRunner,
      events.eventEmitterService,
      membershipService,
      userService,
      inAppNotificationService,
      {
        listServerAdminEmails: async () => serverAdminEmails,
        listUsers: notUsed,
        grantServerAdmin: notUsed,
        revokeServerAdmin: notUsed,
        isAddressTaken: notUsed,
        within: () => {
          throw new Error("not used");
        }
      },
      mailer
    );

    const payloads = async () =>
      (
        await h
          .db(TableName.EventOutbox)
          .where({ consumer, eventType: GATEWAY_OFFLINE_EVENT })
          .select<TEventOutbox[]>("*")
      ).map((row) => {
        // The alert provider reads the payload through this schema, so every emitted payload must pass it.
        GatewayOfflinePayloadSchema.parse(row.payload);
        return row.payload as TGatewayOfflinePayload;
      });

    return { service, gatewayStore, relayStore, addOrgAdmin, inAppNotificationService, mailer, payloads };
  };

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  const setHealthAlertedAt = (gatewayId: string, at: Date | null) =>
    h.db(TableName.GatewayV2).where({ id: gatewayId }).update({ healthAlertedAt: at });

  const alertedIds = async (payloads: () => Promise<TGatewayOfflinePayload[]>) =>
    (await payloads()).flatMap((payload) => payload.targetIds);

  // Probed directly two hours ago and silent since: due for an offline alert.
  const downGateway = async (gatewayStore: GatewayStore, orgId: string, silentForMinutes = 120) => {
    const gateway = Gateway.create({ orgId, name: `gw-${randomId()}` });
    await gatewayStore.insert(gateway);
    await gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion: 0,
      transports: { relayId: null, directAddress: "gw.internal:8443", heartbeat: null, directHeartbeat: null }
    });
    await gatewayStore.recordProbe(gateway.id, {
      transport: "direct",
      at: minutesAgo(silentForMinutes),
      heartbeatTTL: 180
    });
    return gateway;
  };

  describe("GatewayHealthService.notifyOfflineGateways", () => {
    test("should emit one event per gateway when two runs overlap", async () => {
      // Setup
      const { service, gatewayStore, addOrgAdmin, inAppNotificationService, payloads } = build();
      const org = await h.factories.organization();
      const admin = await addOrgAdmin(org.id);
      const gateways = await Promise.all([1, 2, 3].map(() => downGateway(gatewayStore, org.id)));
      const ids = new Set(gateways.map((gateway) => gateway.id));

      // Action
      await Promise.all([service.notifyOfflineGateways(), service.notifyOfflineGateways()]);

      // Assert
      const alerted = (await payloads())
        .flatMap((payload) => payload.targetIds)
        .filter((id) => ids.has(id))
        .sort();
      expect(alerted).toEqual([...ids].sort());
      const bells = inAppNotificationService.sentTo(admin);
      expect(
        bells.flatMap((bell) => gateways.filter((gateway) => (bell.body ?? "").includes(`"${gateway.name}"`)))
      ).toHaveLength(gateways.length);
    });

    test("should raise one event and one bell for a probed gateway that went down and skip one never probed", async () => {
      // Setup
      const { service, gatewayStore, addOrgAdmin, inAppNotificationService, payloads } = build();
      const org = await h.factories.organization();
      const admin = await addOrgAdmin(org.id);
      const down = await downGateway(gatewayStore, org.id, 10);
      const neverConnected = Gateway.create({ orgId: org.id, name: `gw-${randomId()}` });
      await gatewayStore.insert(neverConnected);

      // Action
      await service.notifyOfflineGateways();
      await service.notifyOfflineGateways();

      // Assert
      const alerted = await alertedIds(payloads);
      expect(alerted.filter((id) => id === down.id)).toHaveLength(1);
      expect(alerted).not.toContain(neverConnected.id);
      const bells = inAppNotificationService.sentTo(admin);
      expect(bells).toHaveLength(1);
      expect(bells[0].title).toBe("Gateway Health Alert");
      expect(bells[0].body).toContain(`"${down.name}"`);
      expect(bells[0].body).not.toContain(neverConnected.name);
      const stored = await h.db(TableName.GatewayV2).where({ id: down.id }).first();
      expect(stored?.healthAlertedAt).toBeTruthy();
    });

    test("should not alert again while the gateway stays down, even after an hour", async () => {
      // Setup
      const { service, gatewayStore, payloads } = build();
      const org = await h.factories.organization();
      const gateway = await downGateway(gatewayStore, org.id, 180);
      await setHealthAlertedAt(gateway.id, minutesAgo(120));

      // Action
      await service.notifyOfflineGateways();

      // Assert
      expect(await alertedIds(payloads)).not.toContain(gateway.id);
    });

    test("should alert again once the gateway recovered and an hour has passed", async () => {
      // Setup
      const { service, gatewayStore, payloads } = build();
      const org = await h.factories.organization();
      const gateway = await downGateway(gatewayStore, org.id, 60);
      await setHealthAlertedAt(gateway.id, minutesAgo(120));

      // Action
      await service.notifyOfflineGateways();

      // Assert
      const events = (await payloads()).filter((payload) => payload.targetIds.includes(gateway.id));
      expect(events).toHaveLength(1);
      expect(GatewayOfflinePayloadSchema.parse(events[0]).gateways.map((g) => g.id)).toEqual([gateway.id]);
    });

    test("should not alert before a second check-in is missed", async () => {
      // Setup
      const { service, gatewayStore, payloads } = build();
      const org = await h.factories.organization();
      const gateway = await downGateway(gatewayStore, org.id, 5);

      // Action
      await service.notifyOfflineGateways();

      // Assert
      expect(await alertedIds(payloads)).not.toContain(gateway.id);
    });

    test("should wait for the hour when a gateway recovers and drops again within it", async () => {
      // Setup
      const { service, gatewayStore, payloads } = build();
      const org = await h.factories.organization();
      const gateway = await downGateway(gatewayStore, org.id, 8);
      await setHealthAlertedAt(gateway.id, minutesAgo(10));

      // Action
      await service.notifyOfflineGateways();

      // Assert
      expect(await alertedIds(payloads)).not.toContain(gateway.id);
    });

    test("should split gateways that go offline together into events of the batch size", async () => {
      // Setup
      const { service, gatewayStore, addOrgAdmin, payloads } = build();
      const org = await h.factories.organization();
      await addOrgAdmin(org.id);
      const gateways = await Promise.all(
        Array.from({ length: GATEWAY_OFFLINE_BATCH_SIZE + 2 }, () => downGateway(gatewayStore, org.id, 10))
      );
      const ids = gateways.map((gateway) => gateway.id);

      // Action
      await service.notifyOfflineGateways();

      // Assert
      const events = (await payloads()).filter((payload) => payload.orgId === org.id);
      expect(events.map((event) => event.targetIds.length).sort((a, b) => b - a)).toEqual([
        GATEWAY_OFFLINE_BATCH_SIZE,
        2
      ]);
      expect(events.flatMap((event) => event.targetIds).sort()).toEqual([...ids].sort());
    });
  });

  describe("GatewayHealthService.notifyStaleRelays", () => {
    const insertRelay = async (
      relayStore: RelayStore,
      { orgId, heartbeat }: { orgId: string | null; heartbeat: Date }
    ) => {
      const name = `rl-${randomId()}`;
      const relay = Relay.create({ name, host: `${name}.relay.test`, orgId });
      await relayStore.insert(relay);
      await relayStore.recordHeartbeat(relay.id, heartbeat);
      return relay;
    };

    test("should bell the org's admins once about a relay silent for over an hour", async () => {
      // Setup
      const { service, relayStore, addOrgAdmin, inAppNotificationService } = build();
      const org = await h.factories.organization();
      const admin = await addOrgAdmin(org.id);
      const stale = await insertRelay(relayStore, { orgId: org.id, heartbeat: minutesAgo(120) });
      const fresh = await insertRelay(relayStore, { orgId: org.id, heartbeat: new Date() });

      // Action
      await service.notifyStaleRelays();
      await service.notifyStaleRelays();

      // Assert
      const bells = inAppNotificationService.sentTo(admin);
      expect(bells).toHaveLength(1);
      expect(bells[0].title).toBe("Relay Health Alert");
      expect(bells[0].body).toContain(`"${stale.name}"`);
      expect(bells[0].body).not.toContain(fresh.name);
    });

    test("should mail the server admins once about an instance relay silent for over an hour", async () => {
      // Setup
      const { service, relayStore, mailer } = build(["root@example.com"]);
      const relay = await insertRelay(relayStore, { orgId: null, heartbeat: minutesAgo(120) });
      const mailAbout = () =>
        mailer.sent.filter((mail) =>
          String((mail.substitutions as { names?: unknown } | undefined)?.names).includes(relay.name)
        );

      // Action
      await service.notifyStaleRelays();
      await service.notifyStaleRelays();

      // Assert
      const mails = mailAbout();
      expect(mails).toHaveLength(1);
      expect(mails[0].subjectLine).toBe("Relay Health Alert");
      expect(mails[0].recipients).toEqual(["root@example.com"]);
      expect(mails[0].substitutions).toMatchObject({ type: "instance-relay" });
    });
  });
});
