import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ActorType } from "@app/lib/auth/actor-types";

import { AlertChannelType, AlertPrincipalType, AlertTriggerType } from "../../models/enums";
import { alert as alertRecord, alertChannel } from "../../testing/alert-fixture";
import { buildAlertChannelServiceFixture, OPENED_EVENT, testAlertProvider } from "../../testing/alert-services-fixture";
import { TAlertChannelInput, TChannelRecipientInput } from "../alert-channels/service";
import { TAlertRecipientTransaction } from "../alert-recipients/alert-recipient-transaction";
import { TResourceAlertProvider } from "../dependencies";
import { TPreparedAlert } from "./alert-lifecycle-transaction";
import { AlertLifecycleService, TPrepareAlertForResourceInput } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const RESOURCE_TYPE = "test.resource";
const ORG_ID = randomUUID();
const PROJECT_ID = randomUUID();

const setup = (overrides: Partial<TResourceAlertProvider> = {}) => {
  const fixture = buildAlertChannelServiceFixture();
  const { provider, calls } = testAlertProvider(RESOURCE_TYPE, overrides);
  fixture.registry.register(provider);

  const filtered: { scope: unknown; recipients: TChannelRecipientInput[]; inTransaction: boolean }[] = [];
  const recipientTransaction = {
    filterInScope: async (scope: unknown, recipients: TChannelRecipientInput[]) => {
      filtered.push({ scope, recipients, inTransaction: true });
      return recipients.slice(1);
    }
  } as unknown as TAlertRecipientTransaction;
  const alertRecipientService = {
    filterInScope: async (scope: unknown, recipients: TChannelRecipientInput[]) => {
      filtered.push({ scope, recipients, inTransaction: false });
      return recipients.slice(1);
    },
    within: () => recipientTransaction
  };

  const lifecycle = new AlertLifecycleService(
    fixture.stores.transactionRunner,
    fixture.stores.alertStore,
    fixture.stores.alertChannelStore,
    fixture.registry,
    fixture.ciphers,
    fixture.alertChannelService,
    alertRecipientService
  );

  const userId = fixture.addMember();
  const actor = actorContext({ principal: userPrincipal({ id: userId }), org: actorOrg({ id: ORG_ID }) });

  const inTransaction = <T>(work: (tx: ReturnType<AlertLifecycleService["within"]>) => Promise<T>) =>
    fixture.stores.transactionRunner.run(({ tx }) => work(lifecycle.within(tx)));
  const apply = (prepared: TPreparedAlert) => inTransaction((tx) => tx.applyPreparedAlert(prepared));

  const alerts = () => [...fixture.stores.state.alerts.values()];
  const channels = () => [...fixture.stores.state.channels.values()];

  const detachedSlackMessages: string[][] = [];
  const detach = fixture.stores.alertSlackMessageStore.detachFromAlerts.bind(fixture.stores.alertSlackMessageStore);
  fixture.stores.alertSlackMessageStore.detachFromAlerts = async (ids) => {
    detachedSlackMessages.push(ids);
    return detach(ids);
  };

  return {
    ...fixture,
    lifecycle,
    calls,
    filtered,
    userId,
    actor,
    inTransaction,
    apply,
    alerts,
    channels,
    detachedSlackMessages
  };
};

type TContext = ReturnType<typeof setup>;

const emailChannel = (userId: string): TAlertChannelInput => ({
  name: "email-ch",
  channelType: AlertChannelType.Email,
  recipients: [{ principalType: AlertPrincipalType.User, principalId: userId }]
});

const webhookChannel: TAlertChannelInput = {
  name: "webhook-ch",
  channelType: AlertChannelType.Webhook,
  config: { url: "https://example.com/hook" }
};

const resourceAlert = (
  ctx: TContext,
  channels: TPrepareAlertForResourceInput["channels"],
  actor = ctx.actor
): TPrepareAlertForResourceInput => ({
  actor,
  resourceType: RESOURCE_TYPE,
  resourceId: "resource-1",
  projectId: PROJECT_ID,
  eventType: OPENED_EVENT,
  name: "Resource alert",
  channels
});

const replaceRecipients = (userIds: string[]) => ({
  replaceRecipients: {
    channelType: AlertChannelType.Email,
    recipients: userIds.map((principalId) => ({ principalType: AlertPrincipalType.User, principalId }))
  }
});

// Stores a Slack app channel alert directly, as the alert API would have.
const storeSlackAlert = async (ctx: TContext, resourceId: string, orgId = ORG_ID) => {
  const channel = alertChannel({
    orgId,
    projectId: PROJECT_ID,
    name: "Slack",
    channelType: AlertChannelType.SlackApp,
    workflowIntegrationId: "wi-1"
  });
  const stored = alertRecord({
    orgId,
    projectId: PROJECT_ID,
    resourceType: RESOURCE_TYPE,
    resourceId,
    eventType: OPENED_EVENT,
    condition: null,
    channelIds: [channel.id]
  });
  await ctx.stores.transactionRunner.run(async ({ stores }) => {
    const created = await stores.alertStore.create(stored);
    await stores.alertChannelStore.create(channel, created.id);
  });
  return { alertId: stored.id, channelId: channel.id };
};

describe("an alert a service keeps on its own resource", () => {
  test("is written only when applied", async () => {
    const ctx = setup();
    const prepared = await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, replaceRecipients([ctx.userId])));
    expect(ctx.alerts()).toHaveLength(0);
    expect(ctx.channels()).toHaveLength(0);

    await ctx.apply(prepared);
    expect(ctx.alerts()).toHaveLength(1);
    expect(ctx.channels().map((c) => c.name)).toEqual(["Email"]);
  });

  test("checks the actor's permission and the resource's scope like the alert API", async () => {
    const ctx = setup();
    await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, replaceRecipients([ctx.userId])));
    expect(ctx.calls.permissions.map((call) => call.action)).toEqual(["create"]);

    const refusing = setup({
      assertResourceInScope: async () => {
        throw new Error("resource out of scope");
      }
    });
    await expect(
      refusing.lifecycle.prepareAlertForResource(resourceAlert(refusing, replaceRecipients([refusing.userId])))
    ).rejects.toThrow("resource out of scope");
  });

  test("spreads recipients over as many email channels as they need", async () => {
    const ctx = setup();
    const recipientIds = Array.from({ length: 45 }, () => ctx.addMember());
    await ctx.apply(await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, replaceRecipients(recipientIds))));

    const counts = ctx
      .channels()
      .map((c) => [c.name, ctx.stores.state.recipientsOf(c.id).length])
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    expect(counts).toEqual([
      ["Email", 20],
      ["Email 2", 20],
      ["Email 3", 5]
    ]);
  });

  test("updates the existing alert, reusing its email channel and keeping its other channels", async () => {
    const ctx = setup();
    await ctx.apply(
      await ctx.lifecycle.prepareAlertForResource(
        resourceAlert(ctx, { replaceAll: [emailChannel(ctx.userId), webhookChannel] })
      )
    );
    const before = ctx.channels();
    const [alertBefore] = ctx.alerts();
    const other = ctx.addMember();

    await ctx.apply(await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, replaceRecipients([other]))));

    expect(ctx.alerts().map((a) => a.id)).toEqual([alertBefore.id]);
    expect(
      ctx
        .channels()
        .map((c) => c.id)
        .sort()
    ).toEqual(before.map((c) => c.id).sort());
    const email = ctx.channels().find((c) => c.channelType === AlertChannelType.Email)!;
    expect(email.name).toBe("email-ch");
    expect(ctx.stores.state.recipientsOf(email.id)).toEqual([
      { principalType: AlertPrincipalType.User, principalId: other }
    ]);
    expect(ctx.channels().find((c) => c.channelType === AlertChannelType.Webhook)?.name).toBe("webhook-ch");
  });

  test("refuses a save prepared before another save was applied", async () => {
    const ctx = setup();
    await ctx.apply(
      await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, { replaceAll: [emailChannel(ctx.userId)] }))
    );
    const [second, third] = [ctx.addMember(), ctx.addMember()];

    const first = await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, replaceRecipients([second])));
    const stale = await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, replaceRecipients([third])));
    await ctx.apply(first);

    await expect(ctx.apply(stale)).rejects.toThrow("changed while you were saving");
    const [email] = ctx.channels();
    expect(ctx.stores.state.recipientsOf(email.id)).toEqual([
      { principalType: AlertPrincipalType.User, principalId: second }
    ]);
  });

  test("records a channel added on update as the alert creator's, not the editor's", async () => {
    const ctx = setup();
    await ctx.apply(
      await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, { replaceAll: [emailChannel(ctx.userId)] }))
    );
    const [email] = ctx.channels();
    const editor = actorContext({ principal: userPrincipal({ id: ctx.addMember() }), org: actorOrg({ id: ORG_ID }) });

    await ctx.apply(
      await ctx.lifecycle.prepareAlertForResource(
        resourceAlert(
          ctx,
          {
            replaceAll: [{ id: email.id, name: email.name, channelType: AlertChannelType.Email }, webhookChannel]
          },
          editor
        )
      )
    );

    const added = ctx.channels().find((c) => c.channelType === AlertChannelType.Webhook)!;
    expect(added.createdByActorId).toBe(ctx.userId);
  });

  test("rejects anything applyPreparedAlert was not handed by a prepare method", async () => {
    const ctx = setup();
    await expect(ctx.apply({} as TPreparedAlert)).rejects.toThrow(
      "applyPreparedAlert takes only what a prepare method returned"
    );
  });
});

describe("an alert chosen for a resource that is still being created", () => {
  const newResourceAlert = (ctx: TContext, channels = [emailChannel(ctx.userId), webhookChannel]) => ({
    actor: ctx.actor,
    resourceType: RESOURCE_TYPE,
    resourceId: "new-resource",
    projectId: PROJECT_ID,
    eventType: OPENED_EVENT,
    name: "New resource alert",
    channels
  });

  test("is written only when applied, as the actor who chose it", async () => {
    const ctx = setup();
    const prepared = await ctx.lifecycle.prepareAlertForNewResource(newResourceAlert(ctx));
    expect(ctx.alerts()).toHaveLength(0);

    await ctx.apply(prepared);
    expect(ctx.alerts()).toEqual([
      expect.objectContaining({
        resourceId: "new-resource",
        projectId: PROJECT_ID,
        createdByActorId: ctx.userId,
        enabled: true
      })
    ]);
    expect(
      ctx
        .channels()
        .map((c) => c.name)
        .sort()
    ).toEqual(["email-ch", "webhook-ch"]);
  });

  test("leaves the resource checks to the caller, since the resource doesn't exist yet", async () => {
    const ctx = setup({
      assertResourceInScope: async () => {
        throw new Error("resource out of scope");
      }
    });
    await ctx.lifecycle.prepareAlertForNewResource(newResourceAlert(ctx));
    expect(ctx.calls.permissions).toHaveLength(0);
  });

  test("still checks its channels", async () => {
    const ctx = setup();
    await expect(ctx.lifecycle.prepareAlertForNewResource(newResourceAlert(ctx, []))).rejects.toThrow(
      "At least one channel is required"
    );

    await ctx.lifecycle.prepareAlertForNewResource(newResourceAlert(ctx));
    expect(ctx.calls.gatedChannelTypes.at(-1)).toEqual([AlertChannelType.Email, AlertChannelType.Webhook]);

    const outsider = randomUUID();
    await expect(
      ctx.lifecycle.prepareAlertForNewResource(newResourceAlert(ctx, [emailChannel(outsider)]))
    ).rejects.toThrow();
  });
});

describe("a default alert", () => {
  test("is created as the platform, emailing the project-wide recipients without any user check", async () => {
    const ctx = setup({
      assertPermission: async () => {
        throw new Error("forbidden");
      }
    });
    const prepared = await ctx.lifecycle.prepareDefaultAlert({
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      resourceType: RESOURCE_TYPE,
      resourceId: "resource-1",
      eventType: OPENED_EVENT,
      name: "Default alert",
      recipients: [{ principalType: AlertPrincipalType.ProjectAdmins, principalId: PROJECT_ID }]
    });
    await ctx.apply(prepared);

    expect(ctx.alerts()).toEqual([
      expect.objectContaining({
        name: "Default alert",
        createdByActorId: null,
        createdByActorType: ActorType.PLATFORM,
        triggerType: AlertTriggerType.Event,
        condition: null
      })
    ]);
    const [channel] = ctx.channels();
    expect(channel).toMatchObject({ name: "Email", channelType: AlertChannelType.Email, createdByActorId: null });
    expect(ctx.stores.state.recipientsOf(channel.id)).toEqual([
      { principalType: AlertPrincipalType.ProjectAdmins, principalId: PROJECT_ID }
    ]);
    expect(ctx.calls.permissions).toHaveLength(0);
    expect(ctx.calls.gatedChannelTypes).toHaveLength(0);
  });
});

describe("reaping alerts", () => {
  // The resource's deletion closes its requests, so their messages still get that update.
  test("keeps the alert's Slack messages when its resource is deleted", async () => {
    const ctx = setup();
    const { alertId, channelId } = await storeSlackAlert(ctx, "resource-1");

    const deleted = await ctx.lifecycle.deleteAlertsForDeletedResource({
      resourceType: RESOURCE_TYPE,
      resourceId: "resource-1"
    });

    expect(deleted).toBe(1);
    expect(ctx.alerts()).toHaveLength(0);
    expect(ctx.stores.state.readChannel(channelId)).toBeUndefined();
    expect(ctx.detachedSlackMessages).toEqual([[alertId]]);
  });

  test("deletes a resource's alerts only in the org (and project) named", async () => {
    const ctx = setup();
    const otherOrg = randomUUID();
    const mine = await storeSlackAlert(ctx, "resource-1");
    const theirs = await storeSlackAlert(ctx, "resource-1", otherOrg);

    expect(
      await ctx.lifecycle.deleteAlertsForResource({
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-1",
        orgId: ORG_ID,
        projectId: randomUUID()
      })
    ).toBe(0);
    expect(
      await ctx.lifecycle.deleteAlertsForResource({
        resourceType: RESOURCE_TYPE,
        resourceId: "resource-1",
        orgId: ORG_ID,
        projectId: PROJECT_ID
      })
    ).toBe(1);

    expect(ctx.alerts().map((a) => a.id)).toEqual([theirs.alertId]);
    expect(ctx.detachedSlackMessages).toEqual([[mine.alertId]]);
  });

  test("deletes the alerts of several deleted resources across orgs, and does nothing for none", async () => {
    const ctx = setup();
    await storeSlackAlert(ctx, "resource-1");
    await storeSlackAlert(ctx, "resource-2", randomUUID());
    const kept = await storeSlackAlert(ctx, "resource-3");

    expect(await ctx.lifecycle.deleteAlertsForDeletedResources({ resourceType: RESOURCE_TYPE, resourceIds: [] })).toBe(
      0
    );
    expect(
      await ctx.lifecycle.deleteAlertsForDeletedResources({
        resourceType: RESOURCE_TYPE,
        resourceIds: ["resource-1", "resource-2"]
      })
    ).toBe(2);
    expect(ctx.alerts().map((a) => a.id)).toEqual([kept.alertId]);
  });

  test("deleteAlertsByIds deletes the named alerts with their channels and leaves the rest", async () => {
    const ctx = setup();
    const only = await storeSlackAlert(ctx, "resource-1");
    const other = await storeSlackAlert(ctx, "resource-2");

    expect(await ctx.inTransaction((tx) => tx.deleteAlertsByIds([]))).toBe(0);
    expect(await ctx.inTransaction((tx) => tx.deleteAlertsByIds([only.alertId]))).toBe(1);

    expect(ctx.alerts().map((a) => a.id)).toEqual([other.alertId]);
    expect(ctx.stores.state.readChannel(only.channelId)).toBeUndefined();
    expect(ctx.detachedSlackMessages).toEqual([]);
  });

  test("rolls back with the caller's transaction", async () => {
    const ctx = setup();
    await storeSlackAlert(ctx, "resource-1");

    await expect(
      ctx.inTransaction(async (tx) => {
        await tx.deleteAlertsForDeletedResource({ resourceType: RESOURCE_TYPE, resourceId: "resource-1" });
        throw new Error("caller failed");
      })
    ).rejects.toThrow("caller failed");
    expect(ctx.alerts()).toHaveLength(1);
  });
});

describe("alerts that follow a recreated resource", () => {
  test("move to the new resource id", async () => {
    const ctx = setup();
    const { alertId, channelId } = await storeSlackAlert(ctx, "from");

    await ctx.inTransaction((tx) =>
      tx.moveAlertsToResource({ resourceType: RESOURCE_TYPE, fromResourceId: "from", toResourceId: "to" })
    );

    expect(ctx.stores.state.readAlert(alertId)?.resourceId).toBe("to");
    expect(ctx.stores.state.channelIdsOf(alertId)).toEqual([channelId]);
  });

  test("are copied with every channel column, including the Slack integration it posts through", async () => {
    const ctx = setup();
    const original = await storeSlackAlert(ctx, "from");

    await ctx.inTransaction((tx) =>
      tx.copyAlertsToResource({
        resourceType: RESOURCE_TYPE,
        projectId: PROJECT_ID,
        fromResourceId: "from",
        toResourceId: "to"
      })
    );

    const copy = ctx.alerts().find((a) => a.resourceId === "to")!;
    expect(copy.id).not.toBe(original.alertId);
    expect(ctx.stores.state.readAlert(original.alertId)?.resourceId).toBe("from");
    const [copiedChannelId] = ctx.stores.state.channelIdsOf(copy.id);
    expect(copiedChannelId).not.toBe(original.channelId);
    const source = ctx.stores.state.readChannel(original.channelId)!;
    expect(ctx.stores.state.readChannel(copiedChannelId)).toMatchObject({
      name: "Slack",
      channelType: AlertChannelType.SlackApp,
      workflowIntegrationId: "wi-1",
      encryptedConfig: source.encryptedConfig,
      createdByActorId: source.createdByActorId
    });
  });

  test("are copied only from the named project", async () => {
    const ctx = setup();
    await storeSlackAlert(ctx, "from");

    await ctx.inTransaction((tx) =>
      tx.copyAlertsToResource({
        resourceType: RESOURCE_TYPE,
        projectId: randomUUID(),
        fromResourceId: "from",
        toResourceId: "to"
      })
    );

    expect(ctx.alerts()).toHaveLength(1);
  });
});

describe("reads for the owning product", () => {
  test("lists resource ids, recipients and alerts on the pool and in the transaction", async () => {
    const ctx = setup();
    await ctx.apply(
      await ctx.lifecycle.prepareAlertForResource(resourceAlert(ctx, { replaceAll: [emailChannel(ctx.userId)] }))
    );
    const recipientsInput = {
      resourceType: RESOURCE_TYPE,
      resourceIds: ["resource-1"],
      channelType: AlertChannelType.Email,
      principalType: AlertPrincipalType.User
    };

    expect(await ctx.lifecycle.listResourceIds({ resourceType: RESOURCE_TYPE, limit: 10 })).toEqual(["resource-1"]);
    expect(await ctx.lifecycle.listRecipientsForResources(recipientsInput)).toEqual([
      { resourceId: "resource-1", principalId: ctx.userId }
    ]);
    expect(await ctx.inTransaction((tx) => tx.listResourceIds({ resourceType: RESOURCE_TYPE, limit: 10 }))).toEqual([
      "resource-1"
    ]);
    expect(await ctx.inTransaction((tx) => tx.listRecipientsForResources(recipientsInput))).toEqual([
      { resourceId: "resource-1", principalId: ctx.userId }
    ]);
    const locked = await ctx.inTransaction((tx) =>
      tx.listAlertsForResourceTypeForUpdate({ resourceType: RESOURCE_TYPE, projectId: PROJECT_ID })
    );
    expect(locked.map((a) => a.resourceId)).toEqual(["resource-1"]);
  });

  test("filters recipients through the recipient service, on the pool or in the transaction", async () => {
    const ctx = setup();
    const recipients = [
      { principalType: AlertPrincipalType.User, principalId: "a" },
      { principalType: AlertPrincipalType.User, principalId: "b" }
    ];
    const scope = { orgId: ORG_ID, projectId: PROJECT_ID };

    expect(await ctx.lifecycle.filterRecipientsInScope(scope, recipients)).toEqual([recipients[1]]);
    expect(await ctx.inTransaction((tx) => tx.filterRecipientsInScope(scope, recipients))).toEqual([recipients[1]]);
    expect(ctx.filtered.map((call) => call.inTransaction)).toEqual([false, true]);
  });
});
