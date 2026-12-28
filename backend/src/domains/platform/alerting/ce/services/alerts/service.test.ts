import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeSlackIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-slack-integration-service";
import { slackIntegration } from "@app/domains/platform/workflow-integrations/ce/testing/workflow-integration-fixture";

import { Alert } from "../../models/alert";
import { AlertChannelType, AlertPrincipalType, AlertRunStatus } from "../../models/enums";
import {
  buildAlertChannelServiceFixture,
  MULTIPLE_ALERTS_RESOURCE_TYPE,
  OPENED_EVENT,
  projectsAwaitingDeletion,
  SCHEDULED_EVENT,
  testAlertProvider
} from "../../testing/alert-services-fixture";
import { TAlertChannelInput } from "../alert-channels/service";
import { TAlertStore, TResourceAlertProvider } from "../dependencies";
import { TCreateAlertInput } from "../helpers/alert-writes";
import { AlertService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const RESOURCE_TYPE = "test.resource";
const ORG_ID = randomUUID();
const PROJECT_ID = randomUUID();

const setup = (overrides: Partial<TResourceAlertProvider> = {}, resourceType = RESOURCE_TYPE) => {
  const fixture = buildAlertChannelServiceFixture();
  const { provider, calls } = testAlertProvider(resourceType, overrides);
  fixture.registry.register(provider);

  const pendingDeletion = new Set<string>();
  const slackIntegrationService = new FakeSlackIntegrationService();
  const licenseService = new FakeLicenseService();
  const service = new AlertService(
    fixture.stores.transactionRunner,
    fixture.stores.alertStore,
    fixture.stores.alertChannelStore,
    fixture.stores.alertHistoryStore,
    fixture.registry,
    fixture.ciphers,
    fixture.alertChannelService,
    projectsAwaitingDeletion(pendingDeletion),
    slackIntegrationService,
    licenseService
  );

  const userId = fixture.addMember();
  const actor = actorContext({ principal: userPrincipal({ id: userId }), org: actorOrg({ id: ORG_ID }) });
  const emailChannel: TAlertChannelInput = {
    name: "email-ch",
    channelType: AlertChannelType.Email,
    recipients: [{ principalType: AlertPrincipalType.User, principalId: userId }]
  };
  const webhookChannel: TAlertChannelInput = {
    name: "webhook-ch",
    channelType: AlertChannelType.Webhook,
    config: { url: "https://example.com/hook" }
  };
  const validCreate = (input: Partial<TCreateAlertInput> = {}): TCreateAlertInput => ({
    actor,
    name: "test-alert",
    resourceType,
    resourceId: "resource-1",
    projectId: PROJECT_ID,
    eventType: SCHEDULED_EVENT,
    condition: { alertBefore: "30d" },
    channels: [emailChannel, webhookChannel],
    ...input
  });

  return {
    ...fixture,
    service,
    calls,
    pendingDeletion,
    slackIntegrationService,
    licenseService,
    actor,
    userId,
    emailChannel,
    webhookChannel,
    validCreate
  };
};

const storedAlerts = async (ctx: ReturnType<typeof setup>, resourceType = RESOURCE_TYPE) =>
  [...ctx.stores.state.alerts.values()].filter((alert) => alert.resourceType === resourceType);

describe("alert service", () => {
  test("creates an alert, inlines channels, and checks Create permission", async () => {
    const ctx = setup();
    const alert = await ctx.service.createAlert(ctx.validCreate());

    expect(alert.orgId).toBe(ORG_ID);
    expect(alert.projectId).toBe(PROJECT_ID);
    expect(alert.channels.map((c) => c.channelType).sort()).toEqual(
      [AlertChannelType.Email, AlertChannelType.Webhook].sort()
    );
    expect(ctx.stores.state.channelIdsOf(alert.id)).toHaveLength(2);
    expect(ctx.calls.permissions[0].action).toBe("create");
  });

  test("records the creating actor on the alert and its channels", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());

    const [stored] = await storedAlerts(ctx);
    expect(stored.createdByActorId).toBe(ctx.userId);
    created.channels.forEach((channel) =>
      expect(ctx.stores.state.readChannel(channel.id)?.createdByActorId).toBe(ctx.userId)
    );
  });

  test("validates channel recipients at org scope when the provider asks for it", async () => {
    const orgScoped = setup({ recipientPolicy: { atOrgScope: true }, resolveProjectId: async () => PROJECT_ID });
    const lookups: (string | null)[] = [];
    const prepare = orgScoped.alertChannelService.prepareCreate.bind(orgScoped.alertChannelService);
    orgScoped.alertChannelService.prepareCreate = async (input, scope) => {
      lookups.push(scope.recipientScope.projectId);
      return prepare(input, scope);
    };

    const created = await orgScoped.service.createAlert(orgScoped.validCreate({ projectId: undefined }));

    expect(created.projectId).toBe(PROJECT_ID);
    expect(lookups).toEqual([null, null]);
  });

  test("rejects an unknown resource type", async () => {
    const ctx = setup();
    await expect(ctx.service.createAlert(ctx.validCreate({ resourceType: "nope.unknown" }))).rejects.toThrow(
      "No alert provider is registered for resource type 'nope.unknown'"
    );
  });

  test("rejects a duplicate alert in the same scope", async () => {
    const ctx = setup();
    await ctx.service.createAlert(ctx.validCreate());
    await expect(ctx.service.createAlert(ctx.validCreate())).rejects.toThrow(
      new RuleViolationError({ message: "An alert for this resource and event already exists" })
    );
  });

  test("a concurrent duplicate create surfaces as a readable error, not a 500", async () => {
    const ctx = setup();
    (ctx.stores.alertStore as TAlertStore).findScopedDuplicate = async () => null;
    await ctx.service.createAlert(ctx.validCreate());

    const second = ctx.service.createAlert(ctx.validCreate());
    await expect(second).rejects.toBeInstanceOf(RuleViolationError);
    await expect(second).rejects.toThrow("An alert for this resource and event already exists");
    expect(await storedAlerts(ctx)).toHaveLength(1);
  });

  test("accepts another alert of the same event when the provider allows several", async () => {
    const ctx = setup({ supportsMultipleAlertsPerEvent: true }, MULTIPLE_ALERTS_RESOURCE_TYPE);
    await ctx.service.createAlert(ctx.validCreate());
    await ctx.service.createAlert(ctx.validCreate());
    expect(await storedAlerts(ctx, MULTIPLE_ALERTS_RESOURCE_TYPE)).toHaveLength(2);
  });

  test("refuses another alert once the resource has the maximum when the provider allows several", async () => {
    const ctx = setup(
      {
        supportsMultipleAlertsPerEvent: true,
        getResourceNames: async ({ resourceIds }) => new Map(resourceIds.map((id) => [id, "Payments"]))
      },
      MULTIPLE_ALERTS_RESOURCE_TYPE
    );
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await ctx.service.createAlert(ctx.validCreate());
    }

    await expect(ctx.service.createAlert(ctx.validCreate())).rejects.toThrow(
      "'Payments' can have at most 20 alerts. Delete one before adding another."
    );
    expect(await storedAlerts(ctx, MULTIPLE_ALERTS_RESOURCE_TYPE)).toHaveLength(20);
  });

  test("refuses an alert once the project has the plan's maximum, counting every resource in it", async () => {
    const ctx = setup({ supportsMultipleAlertsPerEvent: true }, MULTIPLE_ALERTS_RESOURCE_TYPE);
    ctx.licenseService.setPlan(ORG_ID, { platformAlertsPerScopeLimit: 2 });
    await ctx.service.createAlert(ctx.validCreate({ resourceId: "resource-1" }));
    await ctx.service.createAlert(ctx.validCreate({ resourceId: "resource-2" }));

    await expect(ctx.service.createAlert(ctx.validCreate({ resourceId: "resource-3" }))).rejects.toThrow(
      "This project already has the maximum of 2 alerts. Delete alerts you no longer use before creating another."
    );
    expect(await storedAlerts(ctx, MULTIPLE_ALERTS_RESOURCE_TYPE)).toHaveLength(2);
  });

  test("counts the org's own alerts apart from its projects' alerts", async () => {
    const ctx = setup({ supportsMultipleAlertsPerEvent: true }, MULTIPLE_ALERTS_RESOURCE_TYPE);
    ctx.licenseService.setPlan(ORG_ID, { platformAlertsPerScopeLimit: 1 });
    await ctx.service.createAlert(ctx.validCreate());
    await ctx.service.createAlert(ctx.validCreate({ projectId: null }));

    await expect(ctx.service.createAlert(ctx.validCreate({ projectId: null }))).rejects.toThrow(
      "This organization already has the maximum of 1 alerts. Delete alerts you no longer use before creating another."
    );
    expect(await storedAlerts(ctx, MULTIPLE_ALERTS_RESOURCE_TYPE)).toHaveLength(2);
  });

  test("allows alerts up to the plan's maximum per scope", async () => {
    const ctx = setup({ supportsMultipleAlertsPerEvent: true }, MULTIPLE_ALERTS_RESOURCE_TYPE);
    ctx.licenseService.setPlan(ORG_ID, { platformAlertsPerScopeLimit: 2 });
    await ctx.service.createAlert(ctx.validCreate());
    await ctx.service.createAlert(ctx.validCreate());

    expect(await storedAlerts(ctx, MULTIPLE_ALERTS_RESOURCE_TYPE)).toHaveLength(2);
  });

  test("lets a provider exempt from the scope cap create past it", async () => {
    const ctx = setup(
      { supportsMultipleAlertsPerEvent: true, exemptFromScopeAlertLimit: true },
      MULTIPLE_ALERTS_RESOURCE_TYPE
    );
    ctx.licenseService.setPlan(ORG_ID, { platformAlertsPerScopeLimit: 1 });
    await ctx.service.createAlert(ctx.validCreate({ resourceId: "resource-1" }));
    await ctx.service.createAlert(ctx.validCreate({ resourceId: "resource-2" }));

    expect(await storedAlerts(ctx, MULTIPLE_ALERTS_RESOURCE_TYPE)).toHaveLength(2);
  });

  test("does not count the scope's alerts when the plan has no cap", async () => {
    const ctx = setup();
    const countSpy = vi.spyOn(ctx.stores.alertStore, "countInScope");

    await ctx.service.createAlert(ctx.validCreate());

    expect(countSpy).not.toHaveBeenCalled();
  });

  test("runs the provider resource-scope check when resourceId is set", async () => {
    const ctx = setup({
      assertResourceInScope: async ({ resourceId }) => {
        if (resourceId) throw new Error("resource out of scope");
      }
    });
    await expect(ctx.service.createAlert(ctx.validCreate({ resourceId: "foreign-resource" }))).rejects.toThrow(
      "resource out of scope"
    );
  });

  // triggerType comes from the provider's event definition, never the request. That's what keeps event-triggered
  // alerts out of the daily scan.
  test("stores and returns the trigger type its event declares", async () => {
    const ctx = setup();

    const scheduled = await ctx.service.createAlert(ctx.validCreate());
    const event = await ctx.service.createAlert(
      ctx.validCreate({ resourceId: "resource-2", eventType: OPENED_EVENT, condition: null })
    );

    expect(scheduled.triggerType).toBe("scheduled");
    expect(event.triggerType).toBe("event");
    expect(ctx.stores.state.readAlert(event.id)?.triggerType).toBe("event");
  });

  test("rejects a resource-less (scope-wide) alert as unsupported", async () => {
    const ctx = setup();
    await expect(ctx.service.createAlert(ctx.validCreate({ resourceId: undefined }))).rejects.toThrow(
      "Alerts for resource type 'test.resource' must be bound to a specific resource. Pass resourceId."
    );
  });

  test("creates a resource-less alert when the provider supports scope-wide alerts", async () => {
    const ctx = setup({ supportsScopeWideAlerts: true });
    const alert = await ctx.service.createAlert(ctx.validCreate({ resourceId: undefined }));
    expect(alert.resourceId).toBeNull();
    expect(alert.projectId).toBe(PROJECT_ID);
  });

  test("checks the condition's scope on create, and on update with the stored condition", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    await ctx.service.updateAlert({ actor: ctx.actor, alertId: created.id, condition: { alertBefore: "5d" } });
    await ctx.service.updateAlert({ actor: ctx.actor, alertId: created.id, name: "renamed" });

    expect(ctx.calls.conditionScopes).toHaveLength(2);
    expect(ctx.calls.conditionScopes[0]).toMatchObject({ condition: { alertBefore: "30d" } });
    expect(ctx.calls.conditionScopes[1]).toMatchObject({
      condition: { alertBefore: "5d" },
      previousCondition: { alertBefore: "30d" }
    });
  });

  test("rejects a condition that fails the provider schema, or is missing when one is required", async () => {
    const ctx = setup();
    await expect(ctx.service.createAlert(ctx.validCreate({ condition: { wrong: 1 } }))).rejects.toThrow(
      /^Invalid alert condition: /
    );
    await expect(ctx.service.createAlert(ctx.validCreate({ condition: undefined }))).rejects.toThrow(
      /Invalid alert condition/
    );
  });

  test("validates the condition against the event's own schema, not a provider-wide one", async () => {
    const ctx = setup();
    await expect(
      ctx.service.createAlert(ctx.validCreate({ eventType: OPENED_EVENT, condition: { alertBefore: "30d" } }))
    ).rejects.toThrow(/Invalid alert condition/);

    const created = await ctx.service.createAlert(ctx.validCreate({ eventType: OPENED_EVENT, condition: null }));
    expect(created.condition).toBeNull();
  });

  test("update validates the condition against the stored event's schema", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    await expect(
      ctx.service.updateAlert({ actor: ctx.actor, alertId: created.id, condition: { alertBefore: 5 } })
    ).rejects.toThrow(/Invalid alert condition/);

    const updated = await ctx.service.updateAlert({
      actor: ctx.actor,
      alertId: created.id,
      condition: { alertBefore: "5d" }
    });
    expect(updated.condition).toEqual({ alertBefore: "5d" });
  });

  test("rejects an event type the provider does not support", async () => {
    const ctx = setup();
    await expect(ctx.service.createAlert(ctx.validCreate({ eventType: "test.resource.renewal" }))).rejects.toThrow(
      "Event type 'test.resource.renewal' is not supported by resource type 'test.resource'"
    );
  });

  test("propagates a permission denial from the provider", async () => {
    const ctx = setup({
      assertPermission: async () => {
        throw new Error("forbidden");
      }
    });
    await expect(ctx.service.createAlert(ctx.validCreate())).rejects.toThrow("forbidden");
  });

  test("rejects an empty channel list on create and update", async () => {
    const ctx = setup();
    await expect(ctx.service.createAlert(ctx.validCreate({ channels: [] }))).rejects.toThrow(
      "At least one channel is required"
    );

    const created = await ctx.service.createAlert(ctx.validCreate());
    await expect(ctx.service.updateAlert({ actor: ctx.actor, alertId: created.id, channels: [] })).rejects.toThrow(
      "At least one channel is required"
    );
  });

  test("refuses more channels than an alert can hold", async () => {
    const ctx = setup();
    const channels = Array.from({ length: 11 }, (_, i) => ({
      name: `hook-${i}`,
      channelType: AlertChannelType.Webhook,
      config: { url: `https://example.com/${i}` }
    }));
    const tooMany = "An alert can have at most 10 channels, and this would leave it with 11";
    await expect(ctx.service.createAlert(ctx.validCreate({ channels }))).rejects.toThrow(tooMany);

    const created = await ctx.service.createAlert(ctx.validCreate());
    await expect(ctx.service.updateAlert({ actor: ctx.actor, alertId: created.id, channels })).rejects.toThrow(tooMany);
  });

  test("listing without a resource returns only resource-less alerts when the provider supports them", async () => {
    const ctx = setup({ supportsScopeWideAlerts: true });
    await ctx.service.createAlert(ctx.validCreate({ resourceId: "resource-1" }));
    const scopeWide = await ctx.service.createAlert(ctx.validCreate({ resourceId: undefined }));

    const listed = await ctx.service.listAlerts({
      actor: ctx.actor,
      resourceType: RESOURCE_TYPE,
      projectId: PROJECT_ID
    });
    expect(listed.map((alert) => alert.id)).toEqual([scopeWide.id]);
    expect(listed[0].channels).toHaveLength(2);
  });

  test("create and list resolve the project from the resource when projectId is omitted", async () => {
    const ctx = setup({ resolveProjectId: async () => PROJECT_ID });

    const created = await ctx.service.createAlert(ctx.validCreate({ projectId: undefined }));
    expect(created.projectId).toBe(PROJECT_ID);

    const listed = await ctx.service.listAlerts({
      actor: ctx.actor,
      resourceType: RESOURCE_TYPE,
      resourceId: "resource-1"
    });
    expect(listed.map((alert) => alert.id)).toEqual([created.id]);
    expect(ctx.calls.permissions.every((call) => call.projectId === PROJECT_ID)).toBe(true);
  });

  test("leaves out alerts whose project is pending deletion", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    ctx.pendingDeletion.add(PROJECT_ID);

    expect(
      await ctx.service.listAlerts({ actor: ctx.actor, resourceType: RESOURCE_TYPE, projectId: PROJECT_ID })
    ).toEqual([]);
    await expect(ctx.service.getAlertById({ actor: ctx.actor, alertId: created.id })).rejects.toThrow(
      `Alert with ID '${created.id}' not found`
    );
  });

  test("shows resource names, filters and the last run only for providers that have them", async () => {
    const plain = setup();
    const created = await plain.service.createAlert(plain.validCreate());
    const view = await plain.service.getAlertById({ actor: plain.actor, alertId: created.id });
    expect(view).not.toHaveProperty("resourceName");
    expect(view).not.toHaveProperty("filters");
    expect(view).not.toHaveProperty("lastRun");

    const rich = setup({
      includeLastRun: true,
      getResourceNames: async ({ resourceIds }) => new Map(resourceIds.map((id) => [id, `name-${id}`])),
      getFilters: async ({ alerts }) => new Map(alerts.map((alert) => [alert.id, { env: [{ id: "e", name: "E" }] }]))
    });
    const richCreated = await rich.service.createAlert(rich.validCreate());
    expect(richCreated).toMatchObject({ resourceName: "name-resource-1", filters: { env: [{ id: "e", name: "E" }] } });
    rich.stores.alertHistoryStore.listLatestRuns = async (alertIds) =>
      alertIds.map((alertId) => ({ alertId, triggeredAt: new Date(0), status: AlertRunStatus.Success }));
    const listed = await rich.service.listAlerts({
      actor: rich.actor,
      resourceType: RESOURCE_TYPE,
      projectId: PROJECT_ID,
      resourceId: "resource-1"
    });
    expect(listed[0]).toMatchObject({
      resourceName: "name-resource-1",
      lastRun: { timestamp: new Date(0), status: AlertRunStatus.Success }
    });
  });

  test("update gates every new channel, even when the alert already has one of that type", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    const existingWebhook = created.channels.find((c) => c.channelType === AlertChannelType.Webhook)!;

    await ctx.service.updateAlert({
      actor: ctx.actor,
      alertId: created.id,
      channels: [
        { id: existingWebhook.id, name: existingWebhook.name, channelType: AlertChannelType.Webhook },
        { name: "second-webhook", channelType: AlertChannelType.Webhook, config: { url: "https://example.com/2" } }
      ]
    });

    expect(ctx.calls.gatedChannelTypes.at(-1)).toEqual([AlertChannelType.Webhook]);
  });

  test("update does not gate channels the alert already has, so a downgraded plan can still edit the alert", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());

    await ctx.service.updateAlert({
      actor: ctx.actor,
      alertId: created.id,
      channels: created.channels.map((c) => ({
        id: c.id,
        name: c.name,
        channelType: c.channelType as AlertChannelType
      }))
    });

    expect(ctx.calls.gatedChannelTypes.at(-1)).toEqual([]);
  });

  test("refuses one email to all recipients for an alert type that does not allow it", async () => {
    const ctx = setup();
    const groupedEmail = { ...ctx.emailChannel, config: { sendOneEmailToAllRecipients: true } };

    await expect(ctx.service.createAlert(ctx.validCreate({ channels: [groupedEmail] }))).rejects.toThrow(
      /sends a separate email to each recipient/
    );
    expect(await storedAlerts(ctx)).toHaveLength(0);
  });

  test("refuses an update that lists the same channel twice", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    const [first] = created.channels;
    const again = { id: first.id, name: first.name, channelType: first.channelType as AlertChannelType };

    await expect(
      ctx.service.updateAlert({ actor: ctx.actor, alertId: created.id, channels: [again, again] })
    ).rejects.toThrow("A channel can only be attached to an alert once");
  });

  test("update gates a disabled channel being enabled again", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    const email = created.channels.find((c) => c.channelType === AlertChannelType.Email)!;
    const webhook = created.channels.find((c) => c.channelType === AlertChannelType.Webhook)!;

    await ctx.service.updateAlert({
      actor: ctx.actor,
      alertId: created.id,
      channels: [
        { id: email.id, name: email.name, channelType: AlertChannelType.Email, enabled: false },
        { id: webhook.id, name: webhook.name, channelType: AlertChannelType.Webhook, enabled: false }
      ]
    });
    expect(ctx.calls.gatedChannelTypes.at(-1)).toEqual([]);

    await ctx.service.updateAlert({
      actor: ctx.actor,
      alertId: created.id,
      channels: [
        { id: email.id, name: email.name, channelType: AlertChannelType.Email },
        { id: webhook.id, name: webhook.name, channelType: AlertChannelType.Webhook, enabled: true }
      ]
    });
    expect(ctx.calls.gatedChannelTypes.at(-1)).toEqual([AlertChannelType.Webhook]);
  });

  test("update replaces the channel list: keeps, changes, deletes and adds", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    const email = created.channels.find((c) => c.channelType === AlertChannelType.Email)!;
    const webhook = created.channels.find((c) => c.channelType === AlertChannelType.Webhook)!;
    const editor = ctx.addMember();
    const editorActor = actorContext({ principal: userPrincipal({ id: editor }), org: actorOrg({ id: ORG_ID }) });

    const updated = await ctx.service.updateAlert({
      actor: editorActor,
      alertId: created.id,
      name: "renamed",
      channels: [
        { id: email.id, name: "email-renamed", channelType: AlertChannelType.Email },
        { name: "added", channelType: AlertChannelType.Webhook, config: { url: "https://example.com/added" } }
      ]
    });

    expect(updated.name).toBe("renamed");
    expect(updated.channels.map((c) => c.name).sort()).toEqual(["added", "email-renamed"]);
    expect(ctx.stores.state.readChannel(webhook.id)).toBeUndefined();
    const added = updated.channels.find((c) => c.name === "added")!;
    // A channel added to a saved alert is recorded as the alert's creator's.
    expect(ctx.stores.state.readChannel(added.id)?.createdByActorId).toBe(ctx.userId);
    expect(updated.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
  });

  test("update refuses a channel the alert doesn't have", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    const foreign = randomUUID();
    await expect(
      ctx.service.updateAlert({
        actor: ctx.actor,
        alertId: created.id,
        channels: [{ id: foreign, name: "x", channelType: AlertChannelType.Webhook }]
      })
    ).rejects.toThrow(`Channel '${foreign}' does not belong to this alert`);
  });

  test("update refuses a save planned before another save committed", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    const alertStore: TAlertStore = ctx.stores.alertStore;
    const findById = alertStore.findById.bind(alertStore);
    alertStore.findById = async (id: string, options?: TReadOptions) => {
      const read = await findById(id, options);
      await ctx.stores.transactionRunner.run(async ({ stores }) => {
        const current = (await stores.alertStore.findByIdForUpdate(id)) as Alert;
        current.rename("concurrent");
        await stores.alertStore.save(current);
      });
      return read;
    };

    const update = ctx.service.updateAlert({ actor: ctx.actor, alertId: created.id, name: "mine" });
    await expect(update).rejects.toBeInstanceOf(StateConflictError);
    await expect(update).rejects.toThrow("This alert was changed while you were saving it. Reload and try again.");
    expect(ctx.stores.state.readAlert(created.id)?.name).toBe("concurrent");
  });

  test("checks Delete permission before deleting an alert, and deletes its channels", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());

    const deleted = await ctx.service.deleteAlert({ actor: ctx.actor, alertId: created.id });

    expect(ctx.calls.permissions.map((call) => call.action)).toContain("delete");
    expect(deleted).toEqual({
      id: created.id,
      name: "test-alert",
      resourceType: RESOURCE_TYPE,
      resourceId: "resource-1",
      resourceName: null,
      eventType: SCHEDULED_EVENT,
      condition: { alertBefore: "30d" },
      orgId: ORG_ID,
      projectId: PROJECT_ID
    });
    expect(ctx.stores.state.readAlert(created.id)).toBeUndefined();
    created.channels.forEach((channel) => expect(ctx.stores.state.readChannel(channel.id)).toBeUndefined());
  });

  test("drops the alert's Slack messages when an admin deletes the alert", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    const detached: string[][] = [];
    ctx.stores.alertSlackMessageStore.detachFromAlerts = async (ids) => {
      detached.push(ids);
    };

    await ctx.service.deleteAlert({ actor: ctx.actor, alertId: created.id });

    expect(detached).toEqual([]);
  });

  test("counts the live alerts posting through a Slack integration once the integration read is allowed", async () => {
    const ctx = setup();
    const integration = slackIntegration({ orgId: ORG_ID });
    ctx.slackIntegrationService.add(integration);
    const integrationId = integration.id;
    ctx.stores.alertChannelStore.listAlertsByWorkflowIntegration = async () => [
      { alertId: "a", projectId: PROJECT_ID },
      { alertId: "b", projectId: "doomed" },
      { alertId: "c", projectId: null }
    ];
    ctx.pendingDeletion.add("doomed");

    expect(await ctx.service.countAlertsUsingSlackIntegration({ actor: ctx.actor, id: integrationId })).toBe(2);
    expect(ctx.slackIntegrationService.reads).toEqual([integrationId]);
  });

  test("returns the provider's telemetry event", () => {
    const ctx = setup({ getTelemetryEvent: ({ action }) => ({ event: "x" as never, properties: { action } }) });
    expect(
      ctx.service.getTelemetryEvent("create" as never, {
        resourceType: RESOURCE_TYPE,
        orgId: ORG_ID,
        projectId: null,
        resourceId: null,
        eventType: SCHEDULED_EVENT
      })
    ).toEqual({ event: "x", properties: { action: "create" } });
    expect(
      ctx.service.getTelemetryEvent("create" as never, {
        resourceType: "unknown",
        orgId: ORG_ID,
        projectId: null,
        resourceId: null,
        eventType: SCHEDULED_EVENT
      })
    ).toBeUndefined();
  });
});

describe("an alert another org owns", () => {
  test("answers 404 on get, update and delete, before any permission check", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());
    ctx.calls.permissions.length = 0;
    const otherOrgActor = actorContext({ principal: userPrincipal(), org: actorOrg() });
    const notFound = `Alert with ID '${created.id}' not found`;

    await expect(ctx.service.getAlertById({ actor: otherOrgActor, alertId: created.id })).rejects.toThrow(
      new EntityNotFoundError({ message: notFound })
    );
    await expect(
      ctx.service.updateAlert({ actor: otherOrgActor, alertId: created.id, name: "renamed" })
    ).rejects.toThrow(notFound);
    await expect(ctx.service.deleteAlert({ actor: otherOrgActor, alertId: created.id })).rejects.toThrow(notFound);

    expect(ctx.calls.permissions).toHaveLength(0);
    expect(ctx.stores.state.readAlert(created.id)?.name).toBe("test-alert");
  });

  test("is read as usual by its own org", async () => {
    const ctx = setup();
    const created = await ctx.service.createAlert(ctx.validCreate());

    const view = await ctx.service.getAlertById({ actor: ctx.actor, alertId: created.id });
    expect(view.id).toBe(created.id);
    expect(view.channels.map((channel) => channel.name)).toContain("email-ch");
  });
});
