import { randomUUID } from "node:crypto";

import { StateConflictError } from "@app/domains/lib/errors";

import { Alert } from "../models/alert";
import { AlertChannel } from "../models/alert-channel";
import { TChannelRecipientRecord } from "../models/channel-recipients";
import { AlertChannelType, AlertPrincipalType, AlertTriggerType } from "../models/enums";
import { TAlertChannelStore, TAlertStore } from "../services/dependencies";
import { alert, alertChannel, uniqueResourceType, userRecipient } from "./alert-fixture";

// Orgs, projects and workflow integrations belong to other domains, so each backend makes its own.
export type TAlertStoresHarness = {
  alertStore: TAlertStore;
  alertChannelStore: TAlertChannelStore;
  newOrgId: () => Promise<string>;
  newProjectId: (orgId: string) => Promise<string>;
  newWorkflowIntegrationId: (orgId: string) => Promise<string>;
};

type TChannelSpec = {
  channelType?: AlertChannelType;
  enabled?: boolean;
  workflowIntegrationId?: string | null;
  recipients?: TChannelRecipientRecord[];
};

export type TAlertSpec = Omit<Parameters<typeof alert>[0], "channelIds"> & { channels?: TChannelSpec[] };

// Creates the alert, then its channels, as the services do: a membership needs both rows.
export const createAlertWithChannels = async (
  harness: TAlertStoresHarness,
  spec: TAlertSpec
): Promise<{ alert: Alert; channels: AlertChannel[] }> => {
  const channels = (spec.channels ?? [{}]).map((channel) =>
    alertChannel({ orgId: spec.orgId, projectId: spec.projectId, ...channel })
  );
  const created = await harness.alertStore.create(alert({ ...spec, channelIds: channels.map((c) => c.id) }));
  await channels.reduce(
    (previous, channel) => previous.then(() => harness.alertChannelStore.create(channel, created.id).then(() => {})),
    Promise.resolve()
  );
  return { alert: created, channels };
};

const ids = (alerts: Alert[]) => alerts.map((a) => a.id);

// Rows are written one await at a time outside a transaction, so each statement gets its own now() and "oldest first"
// is decided by createdAt alone. No case relies on a tie.
export const describeAlertStoreContract = (name: string, setup: () => Promise<TAlertStoresHarness>) => {
  describe(`${name} alert store contract`, () => {
    describe("create", () => {
      test("should return the alert as stored, with its channels attached once they exist", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);

        // Action
        const { alert: created, channels } = await createAlertWithChannels(harness, {
          orgId,
          projectId,
          description: "watch it",
          channels: [{}, { channelType: AlertChannelType.Webhook }]
        });

        // Assert
        const found = await harness.alertStore.findById(created.id);
        expect(found?.toJSON()).toEqual(created.toJSON());
        expect(found?.channelIds).toEqual(channels.map((c) => c.id));
      });

      test.each([
        ["an object", { alertBefore: "7d", tags: ["a"] }],
        ["an array", ["one", "two"]],
        ["a string", "plain"],
        ["null", null]
      ])("should keep a condition that is %s", async (_label, condition) => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();

        // Action
        const { alert: created } = await createAlertWithChannels(harness, { orgId, condition });

        // Assert
        expect((await harness.alertStore.findById(created.id))?.condition).toEqual(condition);
      });

      test("should attach only the listed channels that already exist", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { channels } = await createAlertWithChannels(harness, { orgId });
        const pending = alertChannel({ orgId });

        // Action
        const created = await harness.alertStore.create(alert({ orgId, channelIds: [channels[0].id, pending.id] }));

        // Assert
        expect(created.channelIds).toEqual([channels[0].id, pending.id]);
        expect((await harness.alertStore.findById(created.id))?.channelIds).toEqual([channels[0].id]);
      });

      test("should return null for an alert that does not exist", async () => {
        // Setup
        const { alertStore } = await setup();

        // Action
        const found = await alertStore.findById(randomUUID());

        // Assert
        expect(found).toBeNull();
      });

      test("should refuse a second alert on the same resource and event", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const resourceType = uniqueResourceType();
        const resourceId = randomUUID();
        const { alert: first } = await createAlertWithChannels(harness, { orgId, projectId, resourceType, resourceId });

        // Action
        const result = harness.alertStore.create(
          alert({ orgId, projectId, resourceType, resourceId, channelIds: [randomUUID()] })
        );

        // Assert
        await expect(result).rejects.toThrow(
          new StateConflictError({ message: "An alert for this resource and event already exists" })
        );
        expect(ids(await harness.alertStore.listByScope({ orgId, projectId, resourceType }))).toEqual([first.id]);
      });

      test("should allow the same resource and event in another project or for another event", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const [projectId, otherProjectId] = [await harness.newProjectId(orgId), await harness.newProjectId(orgId)];
        const resourceType = uniqueResourceType();
        const resourceId = randomUUID();
        await createAlertWithChannels(harness, { orgId, projectId, resourceType, resourceId });

        // Action
        await createAlertWithChannels(harness, { orgId, projectId: otherProjectId, resourceType, resourceId });
        await createAlertWithChannels(harness, { orgId, projectId, resourceType, resourceId, eventType: "other" });

        // Assert
        expect(await harness.alertStore.countForResource({ orgId, projectId, resourceType, resourceId })).toBe(2);
      });

      test("should allow several scope-wide alerts of one event", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: null });

        // Action
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: null });

        // Assert
        expect(await harness.alertStore.listByScope({ orgId, resourceType, resourceId: null })).toHaveLength(2);
      });

      test("should allow several alerts of one event on an application", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const spec = { orgId, projectId, resourceType: "cert-manager.application", resourceId: randomUUID() };
        await createAlertWithChannels(harness, spec);

        // Action
        await createAlertWithChannels(harness, spec);
        await createAlertWithChannels(harness, spec);

        // Assert
        expect(await harness.alertStore.countForResource(spec)).toBe(3);
      });
    });

    describe("listEnabledForEvent", () => {
      test("should list the enabled event alerts bound to the resource, oldest first", async () => {
        // Setup
        const harness = await setup();
        const [orgId, otherOrgId] = [await harness.newOrgId(), await harness.newOrgId()];
        const resourceType = "cert-manager.application";
        const resourceId = randomUUID();
        const base = { orgId, resourceType, resourceId: null, eventType: "opened" };
        const { alert: first } = await createAlertWithChannels(harness, { ...base, resourceId });
        await createAlertWithChannels(harness, base);
        await createAlertWithChannels(harness, { ...base, resourceId: randomUUID() });
        await createAlertWithChannels(harness, { ...base, resourceId, eventType: "closed" });
        await createAlertWithChannels(harness, { ...base, resourceId, triggerType: AlertTriggerType.Scheduled });
        await createAlertWithChannels(harness, { ...base, resourceId, enabled: false });
        await createAlertWithChannels(harness, { ...base, resourceId, channels: [{ enabled: false }] });
        await createAlertWithChannels(harness, { ...base, orgId: otherOrgId, resourceId });
        const { alert: second } = await createAlertWithChannels(harness, {
          ...base,
          resourceId,
          channels: [{ enabled: false }, { channelType: AlertChannelType.Webhook }]
        });

        // Action
        const found = await harness.alertStore.listEnabledForEvent({
          orgId,
          resourceType,
          resourceId,
          eventType: "opened"
        });

        // Assert
        expect(ids(found)).toEqual([first.id, second.id]);
      });

      test("should list only scope-wide alerts for an event without a resource", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        const { alert: scopeWide } = await createAlertWithChannels(harness, { orgId, resourceType, resourceId: null });
        await createAlertWithChannels(harness, { orgId, resourceType });

        // Action
        const found = await harness.alertStore.listEnabledForEvent({
          orgId,
          resourceType,
          resourceId: null,
          eventType: "test.event"
        });

        // Assert
        expect(ids(found)).toEqual([scopeWide.id]);
      });

      test("should match alerts of the event's project and of no project when given a project", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const [projectId, otherProjectId] = [await harness.newProjectId(orgId), await harness.newProjectId(orgId)];
        const base = { orgId, resourceType: uniqueResourceType(), resourceId: null };
        const { alert: inProject } = await createAlertWithChannels(harness, { ...base, projectId });
        const { alert: orgWide } = await createAlertWithChannels(harness, base);
        const { alert: elsewhere } = await createAlertWithChannels(harness, { ...base, projectId: otherProjectId });
        const scope = { orgId, resourceType: base.resourceType, eventType: "test.event" };

        // Action
        const withProject = await harness.alertStore.listEnabledForEvent({ ...scope, projectId });
        const withoutProject = await harness.alertStore.listEnabledForEvent(scope);

        // Assert
        expect(ids(withProject)).toEqual([inProject.id, orgWide.id]);
        expect(ids(withoutProject)).toEqual([inProject.id, orgWide.id, elsewhere.id]);
      });
    });

    describe("listEnabledScheduledByResourceType", () => {
      test("should list enabled scheduled alerts with an enabled channel across orgs, oldest first", async () => {
        // Setup
        const harness = await setup();
        const [orgId, otherOrgId] = [await harness.newOrgId(), await harness.newOrgId()];
        const resourceType = uniqueResourceType();
        const base = { resourceType, triggerType: AlertTriggerType.Scheduled };
        const { alert: first } = await createAlertWithChannels(harness, { ...base, orgId });
        await createAlertWithChannels(harness, { ...base, orgId, enabled: false });
        await createAlertWithChannels(harness, { ...base, orgId, channels: [{ enabled: false }] });
        await createAlertWithChannels(harness, { orgId, resourceType });
        await createAlertWithChannels(harness, { ...base, orgId, resourceType: uniqueResourceType() });
        const { alert: second } = await createAlertWithChannels(harness, { ...base, orgId: otherOrgId });

        // Action
        const found = await harness.alertStore.listEnabledScheduledByResourceType(resourceType);

        // Assert
        expect(ids(found)).toEqual([first.id, second.id]);
      });
    });

    describe("listByScope", () => {
      test("should match alerts with no project when no project is given", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const resourceType = uniqueResourceType();
        const { alert: orgAlert } = await createAlertWithChannels(harness, { orgId, resourceType });
        const { alert: projectAlert } = await createAlertWithChannels(harness, { orgId, projectId, resourceType });

        // Action
        const withoutProject = await harness.alertStore.listByScope({ orgId, resourceType, projectId: null });
        const withProject = await harness.alertStore.listByScope({ orgId, resourceType, projectId });

        // Assert
        expect(ids(withoutProject)).toEqual([orgAlert.id]);
        expect(ids(withProject)).toEqual([projectAlert.id]);
      });

      test("should read a null resource as scope-wide and an absent one as any", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        const resourceId = randomUUID();
        const { alert: bound } = await createAlertWithChannels(harness, { orgId, resourceType, resourceId });
        const { alert: scopeWide } = await createAlertWithChannels(harness, { orgId, resourceType, resourceId: null });
        await createAlertWithChannels(harness, { orgId, resourceType });

        // Action
        const onResource = await harness.alertStore.listByScope({ orgId, resourceType, resourceId });
        const wide = await harness.alertStore.listByScope({ orgId, resourceType, resourceId: null });
        const all = await harness.alertStore.listByScope({ orgId, resourceType });

        // Assert
        expect(ids(onResource)).toEqual([bound.id]);
        expect(ids(wide)).toEqual([scopeWide.id]);
        expect(all).toHaveLength(3);
      });

      test("should filter by enabled when asked", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        const { alert: enabled } = await createAlertWithChannels(harness, { orgId, resourceType });
        const { alert: disabled } = await createAlertWithChannels(harness, { orgId, resourceType, enabled: false });

        // Action
        const on = await harness.alertStore.listByScope({ orgId, resourceType, enabled: true });
        const off = await harness.alertStore.listByScope({ orgId, resourceType, enabled: false });

        // Assert
        expect(ids(on)).toEqual([enabled.id]);
        expect(ids(off)).toEqual([disabled.id]);
      });
    });

    describe("listByChannelId", () => {
      test("should list the alerts a channel is attached to", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { alert: owner, channels } = await createAlertWithChannels(harness, { orgId });
        await createAlertWithChannels(harness, { orgId });

        // Action
        const found = await harness.alertStore.listByChannelId(channels[0].id);

        // Assert
        expect(ids(found)).toEqual([owner.id]);
      });
    });

    describe("findScopedDuplicate", () => {
      test("should find the alert on the same resource and event in the same org and project", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const resourceType = uniqueResourceType();
        const resourceId = randomUUID();
        const { alert: existing } = await createAlertWithChannels(harness, {
          orgId,
          projectId,
          resourceType,
          resourceId
        });
        const scope = { orgId, projectId, resourceType, resourceId, eventType: "test.event" };

        // Action
        const found = await harness.alertStore.findScopedDuplicate(scope);
        const otherEvent = await harness.alertStore.findScopedDuplicate({ ...scope, eventType: "other" });
        const noProject = await harness.alertStore.findScopedDuplicate({ ...scope, projectId: null });

        // Assert
        expect(found?.id).toBe(existing.id);
        expect(otherEvent).toBeNull();
        expect(noProject).toBeNull();
      });

      test("should match an org alert when the project is null", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        const resourceId = randomUUID();
        const { alert: existing } = await createAlertWithChannels(harness, { orgId, resourceType, resourceId });

        // Action
        const found = await harness.alertStore.findScopedDuplicate({
          orgId,
          projectId: null,
          resourceType,
          resourceId,
          eventType: "test.event"
        });

        // Assert
        expect(found?.id).toBe(existing.id);
      });
    });

    describe("countForResource", () => {
      test("should count the resource's alerts in the org and project only", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const [projectId, otherProjectId] = [await harness.newProjectId(orgId), await harness.newProjectId(orgId)];
        const resourceType = "cert-manager.application";
        const resourceId = randomUUID();
        await createAlertWithChannels(harness, { orgId, projectId, resourceType, resourceId });
        await createAlertWithChannels(harness, { orgId, projectId, resourceType, resourceId });
        await createAlertWithChannels(harness, { orgId, projectId: otherProjectId, resourceType, resourceId });
        await createAlertWithChannels(harness, { orgId, projectId, resourceType });

        // Action
        const count = await harness.alertStore.countForResource({ orgId, projectId, resourceType, resourceId });

        // Assert
        expect(count).toBe(2);
      });
    });

    describe("countInScope", () => {
      test("should count every alert in the project, or in the org outside any project", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const [projectId, otherProjectId] = [await harness.newProjectId(orgId), await harness.newProjectId(orgId)];
        await createAlertWithChannels(harness, { orgId, projectId, resourceType: "cert-manager.application" });
        await createAlertWithChannels(harness, {
          orgId,
          projectId,
          resourceType: "cert-manager.application",
          resourceId: randomUUID()
        });
        await createAlertWithChannels(harness, {
          orgId,
          projectId: otherProjectId,
          resourceType: "cert-manager.application"
        });
        await createAlertWithChannels(harness, { orgId, projectId: null, resourceType: "networking.gateway" });
        await createAlertWithChannels(harness, {
          orgId: await harness.newOrgId(),
          projectId: null,
          resourceType: "networking.gateway"
        });

        // Action
        const [inProject, inOrg] = await Promise.all([
          harness.alertStore.countInScope({ orgId, projectId, excludeResourceTypes: [] }),
          harness.alertStore.countInScope({ orgId, projectId: null, excludeResourceTypes: [] })
        ]);

        // Assert
        expect(inProject).toBe(2);
        expect(inOrg).toBe(1);
      });

      test("should skip platform-created alerts and the excluded resource types", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        await createAlertWithChannels(harness, { orgId, projectId, resourceType: "cert-manager.application" });
        await createAlertWithChannels(harness, {
          orgId,
          projectId,
          resourceType: "secret-sync",
          createdByActorType: "platform"
        });
        await createAlertWithChannels(harness, { orgId, projectId, resourceType: "secret.reminder" });

        // Action
        const count = await harness.alertStore.countInScope({
          orgId,
          projectId,
          excludeResourceTypes: ["secret.reminder"]
        });

        // Assert
        expect(count).toBe(1);
      });
    });

    describe("listBySelector", () => {
      test("should list the alerts named by id", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { alert: first } = await createAlertWithChannels(harness, { orgId });
        await createAlertWithChannels(harness, { orgId });
        const { alert: third } = await createAlertWithChannels(harness, { orgId });

        // Action
        const found = await harness.alertStore.listBySelector({ ids: [third.id, first.id, randomUUID()] });

        // Assert
        expect(ids(found)).toEqual([first.id, third.id]);
      });

      test("should list the alerts on the resources, narrowed by org and project when given", async () => {
        // Setup
        const harness = await setup();
        const [orgId, otherOrgId] = [await harness.newOrgId(), await harness.newOrgId()];
        const projectId = await harness.newProjectId(orgId);
        const resourceType = uniqueResourceType();
        const [resourceId, otherResourceId] = [randomUUID(), randomUUID()];
        const { alert: inProject } = await createAlertWithChannels(harness, {
          orgId,
          projectId,
          resourceType,
          resourceId
        });
        const { alert: inOrg } = await createAlertWithChannels(harness, {
          orgId,
          resourceType,
          resourceId: otherResourceId
        });
        const { alert: otherOrg } = await createAlertWithChannels(harness, {
          orgId: otherOrgId,
          resourceType,
          resourceId
        });
        await createAlertWithChannels(harness, { orgId, resourceType });
        const selector = { resourceType, resourceIds: [resourceId, otherResourceId] };

        // Action
        const everywhere = await harness.alertStore.listBySelector(selector);
        const inOneOrg = await harness.alertStore.listBySelector({ ...selector, orgId });
        const inOneProject = await harness.alertStore.listBySelector({ ...selector, orgId, projectId });

        // Assert
        expect(ids(everywhere)).toEqual([inProject.id, inOrg.id, otherOrg.id]);
        expect(ids(inOneOrg)).toEqual([inProject.id, inOrg.id]);
        expect(ids(inOneProject)).toEqual([inProject.id]);
      });

      test("should list nothing for an empty selector", async () => {
        // Setup
        const harness = await setup();
        await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });

        // Action
        const byIds = await harness.alertStore.listBySelector({ ids: [] });
        const byResources = await harness.alertStore.listBySelector({ resourceType: "test.event", resourceIds: [] });

        // Assert
        expect(byIds).toEqual([]);
        expect(byResources).toEqual([]);
      });
    });

    describe("listByResourceTypeForUpdate", () => {
      test("should list the project's alerts of the type in id order", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const [projectId, otherProjectId] = [await harness.newProjectId(orgId), await harness.newProjectId(orgId)];
        const resourceType = uniqueResourceType();
        const { alert: first } = await createAlertWithChannels(harness, { orgId, projectId, resourceType });
        const { alert: second } = await createAlertWithChannels(harness, { orgId, projectId, resourceType });
        const { alert: third } = await createAlertWithChannels(harness, {
          orgId,
          projectId,
          resourceType,
          resourceId: null
        });
        await createAlertWithChannels(harness, { orgId, projectId: otherProjectId, resourceType });
        await createAlertWithChannels(harness, { orgId, projectId, resourceType: uniqueResourceType() });

        // Action
        const found = await harness.alertStore.listByResourceTypeForUpdate({ resourceType, projectId });

        // Assert
        expect(ids(found)).toEqual([first.id, second.id, third.id].sort());
      });
    });

    describe("listResourceIds", () => {
      test("should page through the distinct, non-null resource ids of the type in order", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        const resourceIds = [randomUUID(), randomUUID(), randomUUID()];
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: resourceIds[0] });
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: resourceIds[0], eventType: "other" });
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: resourceIds[1] });
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: resourceIds[2] });
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: null });
        await createAlertWithChannels(harness, { orgId, resourceType: uniqueResourceType() });
        const sorted = [...resourceIds].sort();

        // Action
        const all = await harness.alertStore.listResourceIds({ resourceType, limit: 10 });
        const after = await harness.alertStore.listResourceIds({ resourceType, afterResourceId: sorted[0], limit: 10 });

        // Assert
        expect(all).toEqual(sorted);
        expect(after).toEqual(sorted.slice(1));
      });

      test("should stop at the limit", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        const resourceIds = [randomUUID(), randomUUID(), randomUUID()].sort();
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: resourceIds[2] });
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: resourceIds[0] });
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: resourceIds[1] });

        // Action
        const firstPage = await harness.alertStore.listResourceIds({ resourceType, limit: 2 });
        const secondPage = await harness.alertStore.listResourceIds({
          resourceType,
          afterResourceId: firstPage[1],
          limit: 2
        });

        // Assert
        expect(firstPage).toEqual(resourceIds.slice(0, 2));
        expect(secondPage).toEqual(resourceIds.slice(2));
      });
    });

    describe("listRecipientsForResources", () => {
      test("should list distinct principals of the type on the resources' channels of the type", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const projectId = await harness.newProjectId(orgId);
        const resourceType = "cert-manager.application";
        const [resourceId, otherResourceId] = [randomUUID(), randomUUID()];
        const [userId, otherUserId] = [randomUUID(), randomUUID()];
        const shared = { orgId, projectId, resourceType };
        await createAlertWithChannels(harness, {
          ...shared,
          resourceId,
          channels: [
            {
              recipients: [
                userRecipient(userId),
                { principalType: AlertPrincipalType.Group, principalId: randomUUID() }
              ]
            },
            { recipients: [userRecipient(userId)] }
          ]
        });
        await createAlertWithChannels(harness, {
          ...shared,
          resourceId,
          channels: [{ recipients: [userRecipient(userId)] }]
        });
        await createAlertWithChannels(harness, {
          ...shared,
          resourceId: otherResourceId,
          channels: [{ recipients: [userRecipient(otherUserId)] }]
        });
        await createAlertWithChannels(harness, { ...shared, resourceId: randomUUID() });

        // Action
        const found = await harness.alertStore.listRecipientsForResources({
          resourceType,
          resourceIds: [resourceId, otherResourceId],
          channelType: AlertChannelType.Email,
          principalType: AlertPrincipalType.User
        });
        const noneOfType = await harness.alertStore.listRecipientsForResources({
          resourceType,
          resourceIds: [resourceId],
          channelType: AlertChannelType.Webhook,
          principalType: AlertPrincipalType.User
        });

        // Assert
        expect(found).toHaveLength(2);
        expect(found).toEqual(
          expect.arrayContaining([
            { resourceId, principalId: userId },
            { resourceId: otherResourceId, principalId: otherUserId }
          ])
        );
        expect(noneOfType).toEqual([]);
      });
    });

    describe("save", () => {
      test("should write the alert's fields and move updatedAt", async () => {
        // Setup
        const harness = await setup();
        const { alert: created } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });
        const loaded = (await harness.alertStore.findById(created.id))!;
        loaded.rename("renamed");
        loaded.describe("now described");
        loaded.changeCondition({ alertBefore: "1d" });
        loaded.disable();

        // Action
        const saved = await harness.alertStore.save(loaded);

        // Assert
        const found = await harness.alertStore.findById(created.id);
        expect(found?.toJSON()).toEqual(saved?.toJSON());
        expect(found).toMatchObject({ name: "renamed", description: "now described", enabled: false });
        expect(found?.condition).toEqual({ alertBefore: "1d" });
        expect(found!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
      });

      test("should move updatedAt when nothing changed", async () => {
        // Setup
        const harness = await setup();
        const { alert: created } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });

        // Action
        const saved = await harness.alertStore.save(created);

        // Assert
        expect(() => saved!.assertUnchangedSince(created.updatedAt)).toThrow(StateConflictError);
      });

      test("should return null when the alert is gone", async () => {
        // Setup
        const harness = await setup();
        const { alert: created } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });
        await harness.alertStore.deleteByIds([created.id]);
        created.rename("renamed");

        // Action
        const saved = await harness.alertStore.save(created);

        // Assert
        expect(saved).toBeNull();
      });

      test("should replace the channel list, keeping the channels it drops", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { alert: created, channels } = await createAlertWithChannels(harness, { orgId, channels: [{}, {}] });
        const { channels: others } = await createAlertWithChannels(harness, { orgId });
        const loaded = (await harness.alertStore.findById(created.id))!;
        loaded.replaceChannels([channels[1].id, others[0].id]);

        // Action
        await harness.alertStore.save(loaded);

        // Assert
        expect((await harness.alertStore.findById(created.id))?.channelIds).toEqual([channels[1].id, others[0].id]);
        expect(await harness.alertChannelStore.findById(channels[0].id)).not.toBeNull();
        expect(ids(await harness.alertStore.listByChannelId(others[0].id))).toHaveLength(2);
      });
    });

    describe("moveToResource", () => {
      test("should move the type's alerts from one resource to another", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        const [fromResourceId, toResourceId] = [randomUUID(), randomUUID()];
        const { alert: moved } = await createAlertWithChannels(harness, {
          orgId,
          resourceType,
          resourceId: fromResourceId
        });
        const { alert: otherType } = await createAlertWithChannels(harness, {
          orgId,
          resourceType: uniqueResourceType(),
          resourceId: fromResourceId
        });

        // Action
        await harness.alertStore.moveToResource({ resourceType, fromResourceId, toResourceId });

        // Assert
        expect((await harness.alertStore.findById(moved.id))?.resourceId).toBe(toResourceId);
        expect((await harness.alertStore.findById(otherType.id))?.resourceId).toBe(fromResourceId);
      });

      test("should refuse a move onto a resource that already has the alert", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const resourceType = uniqueResourceType();
        const [fromResourceId, toResourceId] = [randomUUID(), randomUUID()];
        const { alert: moving } = await createAlertWithChannels(harness, {
          orgId,
          resourceType,
          resourceId: fromResourceId
        });
        await createAlertWithChannels(harness, { orgId, resourceType, resourceId: toResourceId });

        // Action
        const result = harness.alertStore.moveToResource({ resourceType, fromResourceId, toResourceId });

        // Assert
        await expect(result).rejects.toBeInstanceOf(StateConflictError);
        expect((await harness.alertStore.findById(moving.id))?.resourceId).toBe(fromResourceId);
      });
    });

    describe("deleteByIds", () => {
      test("should delete the alerts and their memberships but not their channels", async () => {
        // Setup
        const harness = await setup();
        const orgId = await harness.newOrgId();
        const { alert: doomed, channels } = await createAlertWithChannels(harness, { orgId });
        const { alert: kept } = await createAlertWithChannels(harness, { orgId });

        // Action
        const count = await harness.alertStore.deleteByIds([doomed.id, randomUUID()]);

        // Assert
        expect(count).toBe(1);
        expect(await harness.alertStore.findById(doomed.id)).toBeNull();
        expect(await harness.alertStore.findById(kept.id)).not.toBeNull();
        expect(await harness.alertStore.listByChannelId(channels[0].id)).toEqual([]);
      });

      test("should delete nothing for an empty list", async () => {
        // Setup
        const harness = await setup();
        const { alert: kept } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });

        // Action
        const count = await harness.alertStore.deleteByIds([]);

        // Assert
        expect(count).toBe(0);
        expect(await harness.alertStore.findById(kept.id)).not.toBeNull();
      });
    });
  });
};
