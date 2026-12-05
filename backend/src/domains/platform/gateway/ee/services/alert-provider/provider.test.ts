import { vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { AlertPermissionAction, formatUtcDate, TAlertContext } from "@app/domains/platform/alerting/ce/module";
import { buildAlerting } from "@app/domains/platform/alerting/ce/testing/build-alerting";
import {
  GATEWAY_OFFLINE_EVENT,
  GATEWAY_RESOURCE_TYPE,
  TGatewayOfflinePayload
} from "@app/domains/platform/gateway/ce/module";
import { FakeGatewayReadService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-read-service";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";

import { GatewayAlertProvider } from "./provider";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.infisical.com" })
}));

const ORG_ID = "org-1";
const LAST_SEEN = new Date("2026-11-24T09:00:00.000Z");
const BOTH_GATEWAY_RULES = [
  { action: "list-gateways", subject: "gateway" },
  { action: "edit-gateways", subject: "gateway" }
];

const setup = ({ rules = BOTH_GATEWAY_RULES }: { rules?: { action: string; subject: string }[] } = {}) => {
  const gatewayReadService = new FakeGatewayReadService();
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async () => Permission.fromRules({ rules: rules as never }) as never;
  return { gatewayReadService, provider: new GatewayAlertProvider(gatewayReadService, orgPermissionService) };
};

const alertContext: TAlertContext = {
  id: "alert-1",
  name: "Gateway offline alert",
  orgId: ORG_ID,
  projectId: null,
  resourceType: GATEWAY_RESOURCE_TYPE,
  resourceId: null,
  eventType: GATEWAY_OFFLINE_EVENT,
  condition: null
};

// The event GatewayHealthService emits for these gateways.
const offlineEvent = (gateways: { id: string; lastSeenAt: Date }[]) => {
  const payload: TGatewayOfflinePayload = {
    orgId: ORG_ID,
    projectId: null,
    resourceType: GATEWAY_RESOURCE_TYPE,
    resourceId: null,
    targetIds: gateways.map((gateway) => gateway.id),
    gateways: gateways.map((gateway) => ({ id: gateway.id, lastSeenAt: gateway.lastSeenAt.toISOString() }))
  };
  return {
    orgId: ORG_ID,
    projectId: null,
    resourceId: null,
    eventType: GATEWAY_OFFLINE_EVENT,
    condition: null,
    targetIds: payload.targetIds,
    payload: payload as unknown as Record<string, unknown>
  };
};

const permissionInput = (action: AlertPermissionAction) => ({
  action,
  orgId: ORG_ID,
  projectId: null,
  resourceId: null,
  actor: { actor: "user", actorId: "user-1", actorAuthMethod: null, actorOrgId: ORG_ID } as never
});

describe("GatewayAlertProvider", () => {
  test("should declare an org-wide event alert that never sends the alert's description", () => {
    // Setup
    const { provider } = setup();

    // Assert
    expect(provider.resourceType).toBe("networking.gateway");
    expect(provider.supportsScopeWideAlerts).toBe(true);
    expect(provider.recipientPolicy).toEqual({ atOrgScope: true });
    expect((provider as { sendsAlertDescription?: boolean }).sendsAlertDescription).toBeFalsy();
  });

  test("should register on Alerting, which checks it implements the discovery its events need", () => {
    // Setup
    const { provider } = setup();
    const { module } = buildAlerting();

    // Action
    module.registerProvider(provider);

    // Assert
    expect(module.alertProviderRegistry.get(GATEWAY_RESOURCE_TYPE)).toBe(provider);
  });
});

describe("GatewayAlertProvider.findEventTargets", () => {
  test("should return the gateways the health check emitted, with when each was last seen", async () => {
    // Setup
    const { provider, gatewayReadService } = setup();
    const gateway = gatewayReadService.addGateway({ orgId: ORG_ID, name: "prod-eu" });

    // Action
    const targets = await provider.findEventTargets(offlineEvent([{ id: gateway.id, lastSeenAt: LAST_SEEN }]));

    // Assert
    expect(targets).toEqual([{ gatewayId: gateway.id, name: "prod-eu", lastSeenAt: LAST_SEEN }]);
  });

  test("should drop a gateway that was deleted or sits in another org", async () => {
    // Setup
    const { provider, gatewayReadService } = setup();
    const elsewhere = gatewayReadService.addGateway({ orgId: "org-2", name: "prod-us" });

    // Action
    const targets = await provider.findEventTargets(
      offlineEvent([
        { id: crypto.randomUUID(), lastSeenAt: LAST_SEEN },
        { id: elsewhere.id, lastSeenAt: LAST_SEEN }
      ])
    );

    // Assert
    expect(targets).toEqual([]);
  });

  test("should refuse an unreadable payload instead of delivering a blank alert", async () => {
    // Setup
    const { provider, gatewayReadService } = setup();
    const gateway = gatewayReadService.addGateway({ orgId: ORG_ID });
    const event = { ...offlineEvent([]), targetIds: [gateway.id], payload: { targetIds: [gateway.id] } };

    // Action
    const result = provider.findEventTargets(event);

    // Assert
    await expect(result).rejects.toThrow(`Unreadable '${GATEWAY_OFFLINE_EVENT}' payload`);
  });
});

describe("GatewayAlertProvider.buildPayload", () => {
  test("should name the gateway and when it was last seen", () => {
    // Setup
    const { provider } = setup();
    const target = { gatewayId: "gw-1", name: "prod-eu", lastSeenAt: LAST_SEEN };

    // Action
    const payload = provider.buildPayload(alertContext, [target], "https://app.infisical.com/organizations/org-1");

    // Assert
    expect(payload).toMatchObject({
      summary: 'Gateway "prod-eu" is offline',
      resourceKind: "Gateway",
      eventLabel: "Offline",
      severity: "critical",
      webhookType: "com.infisical.networking.gateway.offline"
    });
    expect(payload.items).toEqual([
      {
        id: "gw-1",
        title: "prod-eu",
        summary: 'Gateway "prod-eu" is offline',
        identifier: "gw-1",
        fields: [{ label: "Last Seen", value: formatUtcDate(LAST_SEEN) }]
      }
    ]);
  });

  test("should count the gateways when several went offline at once", () => {
    // Setup
    const { provider } = setup();
    const targets = [
      { gatewayId: "gw-1", name: "prod-eu", lastSeenAt: LAST_SEEN },
      { gatewayId: "gw-2", name: "prod-us", lastSeenAt: LAST_SEEN }
    ];

    // Action
    const payload = provider.buildPayload(alertContext, targets, "");

    // Assert
    expect(payload.summary).toBe("2 gateways are offline");
    expect(payload.items.map((item) => item.summary)).toEqual([
      'Gateway "prod-eu" is offline',
      'Gateway "prod-us" is offline'
    ]);
  });
});

describe("GatewayAlertProvider.buildViewUrl", () => {
  test("should link to the organization's networking page", async () => {
    // Setup
    const { provider } = setup();

    // Action
    const url = await provider.buildViewUrl(alertContext);

    // Assert
    expect(url).toBe("https://app.infisical.com/organizations/org-1/networking");
  });
});

describe("GatewayAlertProvider.assertPermission", () => {
  test("should let list access to gateways read alerts and nothing more", async () => {
    // Setup
    const { provider } = setup({ rules: [{ action: "list-gateways", subject: "gateway" }] });

    // Assert
    await expect(provider.assertPermission(permissionInput(AlertPermissionAction.Read))).resolves.toBeUndefined();
    await expect(provider.assertPermission(permissionInput(AlertPermissionAction.Create))).rejects.toThrow();
    await expect(provider.assertPermission(permissionInput(AlertPermissionAction.Edit))).rejects.toThrow();
    await expect(provider.assertPermission(permissionInput(AlertPermissionAction.Delete))).rejects.toThrow();
  });

  test("should let list and edit access to gateways change alerts", async () => {
    // Setup
    const { provider } = setup();

    // Assert
    for (const action of [AlertPermissionAction.Create, AlertPermissionAction.Edit, AlertPermissionAction.Delete]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(provider.assertPermission(permissionInput(action))).resolves.toBeUndefined();
    }
  });
});

describe("GatewayAlertProvider.assertResourceInScope", () => {
  test("should refuse an alert bound to one gateway", async () => {
    // Setup
    const { provider } = setup();

    // Action
    const result = provider.assertResourceInScope({ orgId: ORG_ID, resourceId: "gw-1" });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow("cannot target one gateway");
  });

  test("should refuse an alert scoped to a project", async () => {
    // Setup
    const { provider } = setup();

    // Action
    const result = provider.assertResourceInScope({ orgId: ORG_ID, projectId: "proj-1" });

    // Assert
    await expect(result).rejects.toThrow("cannot be scoped to a project");
  });

  test("should accept an org-wide alert", async () => {
    // Setup
    const { provider } = setup();

    // Action
    const result = provider.assertResourceInScope({ orgId: ORG_ID });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });
});
