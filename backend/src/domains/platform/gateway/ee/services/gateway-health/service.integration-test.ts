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
  GATEWAY_OFFLINE_EVENT,
  GatewayOfflinePayloadSchema,
  TGatewayOfflinePayload
} from "../../../ce/models/gateway-events";
import { PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { InstanceRelayCaStore } from "../../data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "../../data-access/org-relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { Gateway } from "../../models/gateway";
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
  const build = () => {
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

    const service = new GatewayHealthService(
      gatewayStore,
      new RelayStore(connection),
      transactionRunner,
      events.eventEmitterService,
      membershipService,
      userService,
      inAppNotificationService,
      {
        listServerAdminEmails: async () => [],
        listUsers: notUsed,
        grantServerAdmin: notUsed,
        revokeServerAdmin: notUsed
      },
      new FakeMailer()
    );

    const payloads = async () =>
      (
        await h
          .db(TableName.EventOutbox)
          .where({ consumer, eventType: GATEWAY_OFFLINE_EVENT })
          .select<TEventOutbox[]>("*")
      ).map((row) => row.payload as TGatewayOfflinePayload);

    return { service, gatewayStore, addOrgAdmin, inAppNotificationService, payloads };
  };

  // Probed directly two hours ago and silent since: due for an offline alert.
  const downGateway = async (gatewayStore: GatewayStore, orgId: string) => {
    const gateway = Gateway.create({ orgId, name: `gw-${randomId()}` });
    await gatewayStore.insert(gateway);
    await gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion: 0,
      transports: { relayId: null, directAddress: "gw.internal:8443", heartbeat: null, directHeartbeat: null }
    });
    await gatewayStore.recordProbe(gateway.id, {
      transport: "direct",
      at: new Date(Date.now() - 2 * 60 * 60 * 1000),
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
  });
});
