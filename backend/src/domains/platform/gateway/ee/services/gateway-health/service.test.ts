import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TUsersInsert } from "@app/db/schemas";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { TStoreLocks } from "@app/domains/lib/transactions";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { FakeMembershipService } from "@app/domains/platform/access-control/ce/testing/fake-membership-service";
import { PAGERDUTY_MAX_INCIDENTS_PER_RUN } from "@app/domains/platform/alerting/ce/module";
import { TEventInput } from "@app/domains/platform/events/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { FakeInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { TServerAdminService } from "@app/domains/platform/user-accounts/ce/module";
import { InMemoryUserStore } from "@app/domains/platform/user-accounts/ce/testing/in-memory-user-store";
import { SmtpTemplates } from "@app/services/smtp/smtp-templates";

import {
  GATEWAY_OFFLINE_BATCH_SIZE,
  GATEWAY_OFFLINE_EVENT,
  GATEWAY_RESOURCE_TYPE,
  TGatewayOfflinePayload
} from "../../../ce/services/helpers/gateway-events";
import { Gateway } from "../../models/gateway";
import { Relay } from "../../models/relay";
import { InMemoryGatewayLocks } from "../../testing/in-memory-gateway-locks";
import { InMemoryGatewayPoolStore } from "../../testing/in-memory-gateway-pool-store";
import { InMemoryGatewayStore } from "../../testing/in-memory-gateway-store";
import { InMemoryInstanceRelayCaStore } from "../../testing/in-memory-instance-relay-ca-store";
import { InMemoryOrgGatewayCaStore } from "../../testing/in-memory-org-gateway-ca-store";
import { InMemoryOrgRelayCaStore } from "../../testing/in-memory-org-relay-ca-store";
import { InMemoryRelayStore } from "../../testing/in-memory-relay-store";
import { TGatewayStores } from "../dependencies";
import { GatewayHealthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const HOUR_MS = 60 * 60 * 1000;

const notUsed = async (): Promise<never> => {
  throw new Error("not used by GatewayHealthService");
};

const setup = () => {
  const gatewayStore = new InMemoryGatewayStore();
  const gatewayPoolStore = new InMemoryGatewayPoolStore(gatewayStore);
  const orgGatewayCaStore = new InMemoryOrgGatewayCaStore();
  const relayStore = new InMemoryRelayStore();
  const instanceRelayCaStore = new InMemoryInstanceRelayCaStore();
  const orgRelayCaStore = new InMemoryOrgRelayCaStore();
  const parts = [gatewayStore, gatewayPoolStore, orgGatewayCaStore, relayStore, instanceRelayCaStore, orgRelayCaStore];
  const state = {
    snapshot: () => parts.map((part) => part.snapshot()),
    restore: (snapshot: unknown) => parts.forEach((part, index) => part.restore((snapshot as unknown[])[index]))
  };
  const transactionRunner = new InMemoryTransactionRunner<TGatewayStores>(state, (locks: TStoreLocks) => ({
    gatewayStore,
    gatewayPoolStore,
    orgGatewayCaStore,
    relayStore,
    instanceRelayCaStore,
    orgRelayCaStore,
    gatewayLocks: new InMemoryGatewayLocks(locks)
  }));
  const eventEmitterService = new FakeEventEmitterService();
  // The org's admins: their accounts in User Accounts and their org rows in Access Control.
  const membershipService = new FakeMembershipService();
  const userStore = new InMemoryUserStore();
  const userService = { listUsersByIds: (userIds: string[]) => userStore.listByIds(userIds) };
  const addOrgAdmin = async (
    orgId: string,
    {
      user = {},
      status = OrgMembershipStatus.Accepted,
      role = OrgMembershipRole.Admin,
      isActive = true
    }: { user?: Partial<TUsersInsert>; status?: OrgMembershipStatus; role?: string; isActive?: boolean } = {}
  ) => {
    const row = userStore.add(user);
    await membershipService.access.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId: row.id },
      status,
      isActive,
      roles: [{ role }]
    });
    return row.id;
  };
  const inAppNotificationService = new FakeInAppNotificationService();
  const serverAdminEmails: string[] = [];
  const serverAdminService: TServerAdminService = {
    listServerAdminEmails: async () => [...serverAdminEmails],
    listUsers: notUsed,
    grantServerAdmin: notUsed,
    revokeServerAdmin: notUsed,
    isAddressTaken: notUsed,
    within: () => {
      throw new Error("not used");
    }
  };
  const mailer = new FakeMailer();

  const service = new GatewayHealthService(
    gatewayStore,
    relayStore,
    transactionRunner,
    eventEmitterService,
    membershipService,
    userService,
    inAppNotificationService,
    serverAdminService,
    mailer
  );

  // Probed directly two hours ago and silent since: due for an offline alert.
  const downGateway = async (orgId: string, name = `gw-${randomUUID().slice(0, 8)}`) => {
    const gateway = Gateway.create({ orgId, name });
    await gatewayStore.insert(gateway);
    await gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion: 0,
      transports: { relayId: null, directAddress: "gw.internal:8443", heartbeat: null, directHeartbeat: null }
    });
    await gatewayStore.recordProbe(gateway.id, {
      transport: "direct",
      at: new Date(Date.now() - 2 * HOUR_MS),
      heartbeatTTL: 180
    });
    return gateway;
  };

  const staleRelay = async (orgId: string | null, name = `relay-${randomUUID().slice(0, 8)}`) => {
    const relay = Relay.create({ name, host: "relay.test", orgId });
    await relayStore.insert(relay);
    await relayStore.recordHeartbeat(relay.id, new Date(Date.now() - 2 * HOUR_MS));
    return relay;
  };

  const offlinePayloads = () =>
    eventEmitterService.emitted
      .filter((event) => event.type === GATEWAY_OFFLINE_EVENT)
      .map((event) => event.data as TGatewayOfflinePayload);

  return {
    service,
    gatewayStore,
    relayStore,
    eventEmitterService,
    addOrgAdmin,
    inAppNotificationService,
    serverAdminEmails,
    mailer,
    downGateway,
    staleRelay,
    offlinePayloads
  };
};

describe("GatewayHealthService.notifyOfflineGateways", () => {
  test("should emit the legacy offline event in the claim transaction and bell the org's admins", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    const admins = [await h.addOrgAdmin(orgId), await h.addOrgAdmin(orgId)];
    const gateway = await h.downGateway(orgId, "edge");

    // Action
    await h.service.notifyOfflineGateways();

    // Assert
    const lastSeenAt = (await h.gatewayStore.findById(gateway.id))!.lastSeenAt()!;
    expect(h.eventEmitterService.emittedInTransaction).toHaveLength(1);
    const [event] = h.eventEmitterService.emittedInTransaction[0].events as TEventInput[];
    expect(event.type).toBe("networking.gateway.offline");
    expect(event.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(event.data).toEqual({
      orgId,
      projectId: null,
      resourceType: GATEWAY_RESOURCE_TYPE,
      resourceId: null,
      targetIds: [gateway.id],
      gateways: [{ id: gateway.id, lastSeenAt: lastSeenAt.toISOString() }]
    });
    expect(h.inAppNotificationService.sent).toEqual(
      admins.map((userId) => ({
        userId,
        orgId,
        type: NotificationType.GATEWAY_HEALTH_ALERT,
        title: "Gateway Health Alert",
        body: 'The following gateway(s) in your organization may be offline or unreachable: "edge". Please check their status.',
        link: `/organizations/${orgId}/networking`
      }))
    );
    expect((await h.gatewayStore.findById(gateway.id))!.toJSON().healthAlertedAt).not.toBeNull();
  });

  test("should bell only the org's admins that are not invited or ghosts, deactivated ones included", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    const admin = await h.addOrgAdmin(orgId);
    const deactivatedAdmin = await h.addOrgAdmin(orgId, { isActive: false });
    await h.addOrgAdmin(orgId, { status: OrgMembershipStatus.Invited });
    await h.addOrgAdmin(orgId, { user: { isGhost: true } });
    await h.addOrgAdmin(orgId, { role: OrgMembershipRole.Member });
    await h.addOrgAdmin(randomUUID());
    await h.downGateway(orgId);

    // Action
    await h.service.notifyOfflineGateways();

    // Assert
    expect(h.inAppNotificationService.sent.map(({ userId }) => userId).sort()).toEqual(
      [admin, deactivatedAdmin].sort()
    );
  });

  test("should emit one event per batch and bell each org once", async () => {
    // Setup
    const h = setup();
    const orgA = randomUUID();
    const orgB = randomUUID();
    const adminA = await h.addOrgAdmin(orgA);
    const adminB = await h.addOrgAdmin(orgB);
    for (let i = 0; i < GATEWAY_OFFLINE_BATCH_SIZE + 1; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await h.downGateway(orgA);
    }
    await h.downGateway(orgB);

    // Action
    await h.service.notifyOfflineGateways();

    // Assert
    const payloads = h.offlinePayloads();
    expect(payloads.filter((payload) => payload.orgId === orgA).map((payload) => payload.targetIds.length)).toEqual([
      GATEWAY_OFFLINE_BATCH_SIZE,
      1
    ]);
    expect(payloads.filter((payload) => payload.orgId === orgB)).toHaveLength(1);
    expect(h.inAppNotificationService.sentTo(adminA)).toHaveLength(1);
    expect(h.inAppNotificationService.sentTo(adminB)).toHaveLength(1);
  });

  test("should not alert a gateway twice in one outage", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.addOrgAdmin(orgId);
    await h.downGateway(orgId);

    // Action
    await h.service.notifyOfflineGateways();
    await h.service.notifyOfflineGateways();

    // Assert
    expect(h.offlinePayloads()).toHaveLength(1);
    expect(h.inAppNotificationService.sent).toHaveLength(1);
  });

  test("should keep raising the other batches when one batch fails, and roll back the failed claim", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.addOrgAdmin(orgId);
    for (let i = 0; i < GATEWAY_OFFLINE_BATCH_SIZE + 1; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await h.downGateway(orgId);
    }
    const { within } = h.eventEmitterService;
    let calls = 0;
    h.eventEmitterService.within = (tx) => {
      calls += 1;
      if (calls === 1) {
        return {
          emit: async () => {
            throw new Error("outbox insert failed");
          }
        };
      }
      return within(tx);
    };

    // Action
    await h.service.notifyOfflineGateways();

    // Assert
    const payloads = h.offlinePayloads();
    expect(payloads).toHaveLength(1);
    expect(payloads[0].targetIds).toHaveLength(1);
    expect(h.inAppNotificationService.sent).toHaveLength(1);
    expect(await h.gatewayStore.listOfflineDue()).toHaveLength(GATEWAY_OFFLINE_BATCH_SIZE);
  });

  test("should send no bell when the org's only batch fails", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.addOrgAdmin(orgId);
    await h.downGateway(orgId);
    h.eventEmitterService.within = () => ({
      emit: async () => {
        throw new Error("outbox insert failed");
      }
    });

    // Action
    await h.service.notifyOfflineGateways();

    // Assert
    expect(h.inAppNotificationService.sent).toEqual([]);
  });

  test("should emit nothing and send no bell for candidates another run already claimed", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.addOrgAdmin(orgId);
    await h.downGateway(orgId);
    const staleCandidates = await h.gatewayStore.listOfflineDue();
    await h.service.notifyOfflineGateways();
    h.eventEmitterService.emitted = [];
    h.inAppNotificationService.sent = [];
    h.gatewayStore.listOfflineDue = async () => staleCandidates;

    // Action
    await h.service.notifyOfflineGateways();

    // Assert
    expect(h.eventEmitterService.emitted).toEqual([]);
    expect(h.inAppNotificationService.sent).toEqual([]);
  });

  test("should still claim and emit for an org with no admins", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.downGateway(orgId);

    // Action
    await h.service.notifyOfflineGateways();

    // Assert
    expect(h.offlinePayloads()).toHaveLength(1);
    expect(h.inAppNotificationService.sent).toEqual([]);
    expect(await h.gatewayStore.listOfflineDue()).toEqual([]);
  });

  test("should not throw when the bell fails", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.addOrgAdmin(orgId);
    await h.downGateway(orgId);
    h.inAppNotificationService.createUserNotifications = async () => {
      throw new Error("queue down");
    };

    // Action
    const result = h.service.notifyOfflineGateways();

    // Assert
    await expect(result).resolves.toBeUndefined();
    expect(h.offlinePayloads()).toHaveLength(1);
  });
});

describe("GatewayHealthService.notifyStaleRelays", () => {
  test("should mail the server admins about instance relays and stamp them", async () => {
    // Setup
    const h = setup();
    h.serverAdminEmails.push("root@example.com");
    const relay = await h.staleRelay(null, "shared");

    // Action
    await h.service.notifyStaleRelays();

    // Assert
    expect(h.mailer.sent).toEqual([
      {
        recipients: ["root@example.com"],
        subjectLine: "Relay Health Alert",
        substitutions: { type: "instance-relay", names: '"shared"' },
        template: SmtpTemplates.HealthAlert
      }
    ]);
    expect((await h.relayStore.findById(relay.id))!.healthAlertedAt).not.toBeNull();
    expect(h.eventEmitterService.emitted).toEqual([]);
  });

  test("should stamp instance relays even with no server admin to mail", async () => {
    // Setup
    const h = setup();
    const relay = await h.staleRelay(null);

    // Action
    await h.service.notifyStaleRelays();

    // Assert
    expect(h.mailer.sent).toEqual([]);
    expect((await h.relayStore.findById(relay.id))!.healthAlertedAt).not.toBeNull();
  });

  test("should bell the admins of an org's relays and stamp them", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    const admin = await h.addOrgAdmin(orgId);
    const first = await h.staleRelay(orgId, "r1");
    const second = await h.staleRelay(orgId, "r2");

    // Action
    await h.service.notifyStaleRelays();

    // Assert
    expect(h.inAppNotificationService.sent).toEqual([
      {
        userId: admin,
        orgId,
        type: NotificationType.RELAY_HEALTH_ALERT,
        title: "Relay Health Alert",
        body: 'The following relay(s) in your organization may be offline as they haven\'t reported a heartbeat in over an hour: "r1", "r2". Please check their status.',
        link: `/organizations/${orgId}/networking`
      }
    ]);
    expect(h.mailer.sent).toEqual([]);
    expect((await h.relayStore.findById(first.id))!.healthAlertedAt).not.toBeNull();
    expect((await h.relayStore.findById(second.id))!.healthAlertedAt).not.toBeNull();
  });

  test("should leave an org's relays unstamped when the org has no admins", async () => {
    // Setup
    const h = setup();
    const relay = await h.staleRelay(randomUUID());

    // Action
    await h.service.notifyStaleRelays();

    // Assert
    expect(h.inAppNotificationService.sent).toEqual([]);
    expect((await h.relayStore.findById(relay.id))!.healthAlertedAt).toBeNull();
  });

  test("should leave a group unstamped when its notification fails and carry on with the others", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.addOrgAdmin(orgId);
    h.serverAdminEmails.push("root@example.com");
    const instanceRelay = await h.staleRelay(null);
    const orgRelay = await h.staleRelay(orgId);
    h.mailer.failWith = new Error("smtp down");

    // Action
    await h.service.notifyStaleRelays();

    // Assert
    expect((await h.relayStore.findById(instanceRelay.id))!.healthAlertedAt).toBeNull();
    expect((await h.relayStore.findById(orgRelay.id))!.healthAlertedAt).not.toBeNull();
  });
});

describe("GatewayHealthService.runHealthChecks", () => {
  test("should run the gateway pass, then the relay pass", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.addOrgAdmin(orgId);
    await h.downGateway(orgId);
    await h.staleRelay(orgId);

    // Action
    await h.service.runHealthChecks();

    // Assert
    expect(h.inAppNotificationService.sent.map((notification) => notification.type)).toEqual([
      NotificationType.GATEWAY_HEALTH_ALERT,
      NotificationType.RELAY_HEALTH_ALERT
    ]);
  });

  test("should skip the relay pass when the gateway candidates cannot be read", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    await h.addOrgAdmin(orgId);
    const relay = await h.staleRelay(orgId);
    h.gatewayStore.listOfflineDue = async () => {
      throw new Error("replica down");
    };

    // Action
    const result = h.service.runHealthChecks();

    // Assert
    await expect(result).rejects.toThrow("replica down");
    expect((await h.relayStore.findById(relay.id))!.healthAlertedAt).toBeNull();
  });
});

describe("GATEWAY_OFFLINE_BATCH_SIZE", () => {
  test("should equal PagerDuty's per-run incident cap", () => {
    // Setup
    const cap = PAGERDUTY_MAX_INCIDENTS_PER_RUN;

    // Action
    const batchSize = GATEWAY_OFFLINE_BATCH_SIZE;

    // Assert
    expect(batchSize).toBe(cap);
  });
});
