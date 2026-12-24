import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { AlertPermissionAction, formatUtcDate, TAlertContext } from "@app/domains/platform/alerting/ce/module";
import { buildAlerting } from "@app/domains/platform/alerting/ce/testing/build-alerting";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";

import { AuditLogStream, LogProvider } from "../../models/audit-log-stream";
import { InMemoryAuditLogStreamStore } from "../../testing/in-memory-audit-log-stream-store";
import {
  AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
  AUDIT_LOG_STREAM_RESOURCE_TYPE,
  toDeliveryFailedPayload
} from "../helpers/stream-delivery-events";
import { AuditLogStreamAlertProvider, TAuditLogStreamAlertTarget } from "./provider";

const ORG_ID = "org-1";
const FAILING_SINCE = new Date("2026-11-24T09:00:00.000Z");
const BOTH_STREAM_RULES = [{ action: ["read", "edit"], subject: "audit-log-streams" }];

const setup = ({ rules = BOTH_STREAM_RULES }: { rules?: { action: string | string[]; subject: string }[] } = {}) => {
  const auditLogStreamStore = new InMemoryAuditLogStreamStore();
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async () => Permission.fromRules({ rules: rules as never }) as never;
  const seedStream = (provider: LogProvider, orgId = ORG_ID) =>
    auditLogStreamStore.insert(
      AuditLogStream.create({ orgId, provider, encryptedCredentials: Buffer.from("encrypted"), filters: null })
    );
  return {
    seedStream,
    provider: new AuditLogStreamAlertProvider(auditLogStreamStore, orgPermissionService, "https://app.infisical.com")
  };
};

const alertContext: TAlertContext = {
  id: "alert-1",
  name: "Stream failing",
  orgId: ORG_ID,
  projectId: null,
  resourceType: AUDIT_LOG_STREAM_RESOURCE_TYPE,
  resourceId: null,
  eventType: AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
  condition: null
};

// The event stream delivery emits when the stream starts failing.
const deliveryFailedEvent = (streamId: string) => {
  const payload = toDeliveryFailedPayload({
    orgId: ORG_ID,
    streamId,
    provider: LogProvider.Splunk,
    errorMessage: "connect ECONNREFUSED",
    droppedCount: 3,
    failingSince: FAILING_SINCE
  });
  return {
    orgId: ORG_ID,
    projectId: null,
    resourceId: null,
    eventType: AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
    condition: null,
    targetIds: payload.targetIds,
    payload: payload as unknown as Record<string, unknown>
  };
};

const target = (overrides: Partial<TAuditLogStreamAlertTarget> = {}): TAuditLogStreamAlertTarget => ({
  streamId: "stream-1",
  provider: LogProvider.SumoLogic,
  errorMessage: "connect ECONNREFUSED",
  droppedCount: 3,
  failingSince: FAILING_SINCE,
  ...overrides
});

const permissionInput = (action: AlertPermissionAction) => ({
  action,
  orgId: ORG_ID,
  projectId: null,
  resourceId: null,
  actor: { actor: "user", actorId: "user-1", actorAuthMethod: null, actorOrgId: ORG_ID } as never
});

describe("AuditLogStreamAlertProvider", () => {
  // This product's alert form saved descriptions that were never sent, so sending them would be a surprise.
  test("should declare an org-wide event alert that never sends the alert's description", () => {
    // Setup
    const { provider } = setup();

    // Assert
    expect(provider.resourceType).toBe("audit-log.stream");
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
    expect(module.alertProviderRegistry.get(AUDIT_LOG_STREAM_RESOURCE_TYPE)).toBe(provider);
  });
});

describe("AuditLogStreamAlertProvider.findEventTargets", () => {
  test("should return the failing stream with the event's error, dropped count and start", async () => {
    // Setup
    const { provider, seedStream } = setup();
    const stream = await seedStream(LogProvider.Splunk);

    // Action
    const targets = await provider.findEventTargets(deliveryFailedEvent(stream.id));

    // Assert
    expect(targets).toEqual([
      {
        streamId: stream.id,
        provider: LogProvider.Splunk,
        errorMessage: "connect ECONNREFUSED",
        droppedCount: 3,
        failingSince: FAILING_SINCE
      }
    ]);
  });

  test("should drop a stream that was deleted or sits in another org", async () => {
    // Setup
    const { provider, seedStream } = setup();
    const elsewhere = await seedStream(LogProvider.Splunk, "org-2");

    // Action
    const targets = await provider.findEventTargets({
      ...deliveryFailedEvent(elsewhere.id),
      targetIds: [randomUUID(), elsewhere.id]
    });

    // Assert
    expect(targets).toEqual([]);
  });

  test("should refuse an unreadable payload instead of delivering a blank alert", async () => {
    // Setup
    const { provider, seedStream } = setup();
    const stream = await seedStream(LogProvider.Splunk);

    // Action
    const result = provider.findEventTargets({
      ...deliveryFailedEvent(stream.id),
      payload: { targetIds: [stream.id] }
    });

    // Assert
    await expect(result).rejects.toThrow(`Unreadable '${AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT}' payload`);
  });
});

describe("AuditLogStreamAlertProvider.buildPayload", () => {
  test("should name the provider of a single failing stream and list its error and undelivered events", () => {
    // Setup
    const { provider } = setup();

    // Action
    const payload = provider.buildPayload(alertContext, [target()], "https://view");

    // Assert
    expect(payload.summary).toBe("Audit log events failed to reach the Sumo Logic stream");
    expect(payload.items).toEqual([
      {
        id: "stream-1",
        title: "Sumo Logic stream",
        identifier: "stream-1",
        fields: [
          { label: "Provider", value: "Sumo Logic" },
          { label: "Error", value: "connect ECONNREFUSED" },
          { label: "Undelivered Events", value: "3" },
          { label: "Failing Since", value: formatUtcDate(FAILING_SINCE) }
        ]
      }
    ]);
    expect(payload).toMatchObject({
      eventKey: AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
      eventLabel: "Delivery Failed",
      webhookType: "com.infisical.audit-log.stream.delivery-failed",
      resourceKind: "Audit Log Stream",
      resourceOwnerKind: "Organization",
      severity: "critical"
    });
  });

  test("should count the streams when several fail, and show an unknown provider as stored", () => {
    // Setup
    const { provider } = setup();

    // Action
    const payload = provider.buildPayload(
      alertContext,
      [target(), target({ streamId: "stream-2", provider: "unknown" as LogProvider })],
      "https://view"
    );

    // Assert
    expect(payload.summary).toBe("Audit log events failed to reach 2 streams");
    expect(payload.items[1].title).toBe("unknown stream");
  });
});

describe("AuditLogStreamAlertProvider.buildViewUrl", () => {
  test("should link to the org's log streams", async () => {
    // Setup
    const { provider } = setup();

    // Action
    const url = await provider.buildViewUrl(alertContext);

    // Assert
    expect(url).toBe(`https://app.infisical.com/organizations/${ORG_ID}/audit-logs?selectedTab=streams`);
  });
});

describe("AuditLogStreamAlertProvider.assertResourceInScope", () => {
  test.each([
    [
      { resourceId: "stream-1" },
      "Audit log stream alerts apply to every stream in the organization and cannot target one stream"
    ],
    [
      { projectId: "project-1" },
      "Audit log stream alerts apply to the whole organization and cannot be scoped to a project"
    ]
  ])("should refuse an alert scoped to %o", async (scope, message) => {
    // Setup
    const { provider } = setup();

    // Action
    const result = provider.assertResourceInScope({ orgId: ORG_ID, ...scope });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message }));
  });

  test("should accept an org-wide alert", async () => {
    // Setup
    const { provider } = setup();

    // Action
    const result = provider.assertResourceInScope({ orgId: ORG_ID, projectId: null, resourceId: null });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });
});

describe("AuditLogStreamAlertProvider.assertPermission", () => {
  test.each([
    [AlertPermissionAction.Read, [{ action: "read", subject: "audit-log-streams" }]],
    [AlertPermissionAction.Delete, [{ action: "edit", subject: "audit-log-streams" }]]
  ])("should allow %s with only the action it needs", async (action, rules) => {
    // Setup
    const { provider } = setup({ rules });

    // Action
    const result = provider.assertPermission(permissionInput(action));

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should refuse a create to a role with edit but not read on log streams", async () => {
    // Setup
    const { provider } = setup({ rules: [{ action: "edit", subject: "audit-log-streams" }] });

    // Action
    const result = provider.assertPermission(permissionInput(AlertPermissionAction.Create));

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});
