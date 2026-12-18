import crypto from "node:crypto";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { logger } from "@app/lib/logger";

import { ChannelRecipients } from "../../models/channel-recipients";
import { AlertChannelType, AlertPermissionAction, AlertPrincipalType } from "../../models/enums";
import { TAlertChannelService, TChannelRecipientInput } from "../alert-channels/service";
import { TAlertRecipientService } from "../alert-recipients/service";
import {
  TAlertChannelCiphers,
  TAlertChannelSender,
  TAlertChannelSenders,
  TAlertChannelStore,
  TAlertChannelTestCooldownCache,
  TAlertPayload,
  TAlertRecipient,
  TAlertRecipientScope,
  TAlertStore,
  TResourceAlertProvider
} from "../dependencies";
import {
  assertChannelConfigsAllowed,
  mergeChannelConfigWithStored,
  parseChannelConfig,
  requireChannelSender
} from "../helpers/channel-config";
import { findLiveAlert } from "../helpers/pending-deletion";
import { getRecipientBatches, recipientScopeOf } from "../helpers/recipient-scope";
import { TAlertProviderRegistry } from "../provider-registry/registry";

// A test runs against a channel the caller is still editing, so the config comes inline. `channelId` only names a
// saved channel to inherit secret fields from.
export type TTestAlertChannelInput = {
  actor: TActorContext;
  resourceType: string;
  resourceId?: string | null;
  projectId?: string | null;
  alertId?: string;
  channelId?: string;
  channelType: AlertChannelType;
  config?: Record<string, unknown>;
  recipients?: TChannelRecipientInput[];
  description?: string;
};

export type TTestAlertChannelResult = {
  // The actor already sent a test on this channel type within the cooldown; nothing was sent.
  rateLimited?: { retryAfterSeconds: number };
  success: boolean;
  deliveredTo?: number;
  error?: string;
  // For the audit log.
  projectId: string | null;
  resourceName: string | null;
  // The saved channel's name when the test was of a saved channel.
  channelName: string | null;
};

export type TAlertChannelTestService = {
  // One test per actor, org and channel type per cooldown. The router answers rateLimited with a 429.
  testChannel(input: TTestAlertChannelInput): Promise<TTestAlertChannelResult>;
};

type TSendOutcome = Omit<TTestAlertChannelResult, "projectId" | "resourceName" | "channelName">;

// Stands in for the channel id in a test send, which has no saved channel.
const TEST_CHANNEL_ID = "test";
const MAX_TEST_RECIPIENTS = 10;
const MAX_ERROR_LENGTH = 300;
const TEST_ALERT_NAME = "Sample alert";
const TEST_ITEMS = [
  {
    id: "sample",
    title: "Sample item",
    fields: [{ label: "Detail", value: "Sample value" }]
  }
];

export class AlertChannelTestService implements TAlertChannelTestService {
  constructor(
    private readonly registry: Pick<TAlertProviderRegistry, "require">,
    private readonly alertStore: Pick<TAlertStore, "findById" | "listByChannelId">,
    private readonly alertChannelStore: Pick<TAlertChannelStore, "findById">,
    private readonly projectsService: TProjectsService,
    private readonly senders: TAlertChannelSenders,
    private readonly ciphers: TAlertChannelCiphers,
    private readonly alertChannelService: Pick<
      TAlertChannelService,
      "validateRecipients" | "assertActorMayUseConfig" | "assertActorMayGroupRecipients"
    >,
    private readonly alertRecipientService: Pick<TAlertRecipientService, "resolveMany">,
    private readonly alertChannelTestCooldownCache: TAlertChannelTestCooldownCache,
    // The test payload's view link.
    private readonly siteUrl: string | undefined
  ) {}

  async testChannel(input: TTestAlertChannelInput): Promise<TTestAlertChannelResult> {
    const orgId = input.actor.org.id;
    const provider = this.registry.require(input.resourceType);
    const projectId =
      input.projectId || !provider.resolveProjectId
        ? (input.projectId ?? null)
        : await provider.resolveProjectId({ orgId, resourceId: input.resourceId });

    let savedDescription: string | undefined;
    if (input.alertId) {
      savedDescription = await this.findSavedDescription(input, projectId);
    }

    await provider.assertPermission({
      action: input.alertId ? AlertPermissionAction.Edit : AlertPermissionAction.Create,
      orgId,
      projectId,
      resourceId: input.resourceId,
      actor: input.actor
    });
    await provider.assertResourceInScope({ orgId, projectId, resourceId: input.resourceId });

    if (!input.channelId) {
      await provider.assertChannelTypesAllowed?.({ orgId, channelTypes: [input.channelType] });
    }

    const { config, channelName } = await this.resolveConfig(input, projectId);
    assertChannelConfigsAllowed(provider, [{ channelType: input.channelType, config }]);
    await this.alertChannelService.assertActorMayGroupRecipients({
      actor: input.actor,
      channelType: input.channelType,
      config,
      recipients: input.recipients ?? []
    });
    const resourceName =
      input.resourceId && provider.getResourceNames
        ? ((await provider.getResourceNames({ orgId, resourceIds: [input.resourceId] })).get(input.resourceId) ?? null)
        : null;
    // An empty string is the editor's cleared field, so only an omitted description falls back to the saved one.
    const description = input.description ?? savedDescription;
    const outcome = await this.sendTest({ ...input, description }, projectId, provider, config);
    return { ...outcome, projectId, resourceName, channelName };
  }

  // Primary, so a test sent right after saving the alert shows the description that was just saved.
  private async findSavedDescription(
    input: TTestAlertChannelInput,
    projectId: string | null
  ): Promise<string | undefined> {
    const alertId = input.alertId as string;
    const alert = await findLiveAlert(this.alertStore, this.projectsService, alertId, ReadFrom.Primary);
    if (
      !alert ||
      alert.orgId !== input.actor.org.id ||
      alert.resourceType !== input.resourceType ||
      (alert.resourceId ?? null) !== (input.resourceId ?? null) ||
      (alert.projectId ?? null) !== projectId
    ) {
      throw new EntityNotFoundError({ message: `Alert with ID '${alertId}' was not found in this scope` });
    }
    return alert.description ?? undefined;
  }

  private async assertChannelOwnersPermit(channelId: string, input: TTestAlertChannelInput): Promise<void> {
    const owners = await this.alertStore.listByChannelId(channelId);
    if (owners.length === 0) {
      throw new EntityNotFoundError({ message: `Channel with ID '${channelId}' was not found in this scope` });
    }

    for (const owner of owners) {
      if (owner.orgId !== input.actor.org.id) {
        throw new EntityNotFoundError({ message: `Channel with ID '${channelId}' was not found in this scope` });
      }

      // eslint-disable-next-line no-await-in-loop
      await this.registry.require(owner.resourceType).assertPermission({
        action: AlertPermissionAction.Edit,
        orgId: owner.orgId,
        projectId: owner.projectId,
        resourceId: owner.resourceId,
        actor: input.actor
      });
    }
  }

  private async resolveConfig(
    input: TTestAlertChannelInput,
    projectId: string | null
  ): Promise<{ config: Record<string, unknown>; channelName: string | null }> {
    const sender = requireChannelSender(this.senders, input.channelType);
    const incoming = input.config ?? {};

    if (!input.channelId) {
      const config = parseChannelConfig(sender, input.channelType, incoming);
      await this.alertChannelService.assertActorMayUseConfig({
        actor: input.actor,
        channelType: input.channelType,
        config
      });
      return { config, channelName: null };
    }

    const channel = await this.alertChannelStore.findById(input.channelId);
    if (!channel || channel.orgId !== input.actor.org.id || (channel.projectId ?? null) !== projectId) {
      throw new EntityNotFoundError({ message: `Channel with ID '${input.channelId}' was not found in this scope` });
    }
    if (channel.channelType !== input.channelType) {
      throw new RuleViolationError({
        message: `Channel '${input.channelId}' is a ${channel.channelType} channel, not ${input.channelType}`
      });
    }

    await this.assertChannelOwnersPermit(channel.id, input);

    const cipher = await this.ciphers.forScope({ orgId: channel.orgId, projectId: channel.projectId });
    const stored = cipher.decrypt(channel.encryptedConfig);

    const merged = mergeChannelConfigWithStored(sender, incoming, stored);
    const config = parseChannelConfig(sender, input.channelType, merged);
    await this.alertChannelService.assertActorMayUseConfig({
      actor: input.actor,
      channelType: input.channelType,
      config,
      existingConfig: stored
    });
    return { config, channelName: channel.name };
  }

  private async resolveRecipients(
    input: TTestAlertChannelInput,
    scope: TAlertRecipientScope
  ): Promise<TAlertRecipient[]> {
    const rows = input.recipients ?? [];
    if (rows.length === 0) return [];

    if (scope.allowEmailAddresses) {
      await this.alertChannelService.validateRecipients(input.actor.org.id, scope, rows);
    } else {
      ChannelRecipients.assertTypesAllowed(rows, scope);
    }

    const resolved = await this.alertRecipientService.resolveMany(new Map([[TEST_CHANNEL_ID, rows]]), {
      orgId: input.actor.org.id,
      projectId: scope.projectId
    });
    return (resolved.get(TEST_CHANNEL_ID) ?? []).slice(0, MAX_TEST_RECIPIENTS);
  }

  private async sendTest(
    input: TTestAlertChannelInput,
    projectId: string | null,
    provider: TResourceAlertProvider,
    config: Record<string, unknown>
  ): Promise<TSendOutcome> {
    const sender = requireChannelSender(this.senders, input.channelType);
    const recipients = sender.directed
      ? await this.resolveRecipients(input, recipientScopeOf(provider, projectId))
      : [];
    if (sender.directed && recipients.length === 0) {
      // Approvers are read from the request an event names, and a test has none.
      const rows = input.recipients ?? [];
      const onlyApprovers = rows.length > 0 && rows.every((r) => r.principalType === AlertPrincipalType.Approvers);
      return {
        success: false,
        error: onlyApprovers
          ? "A test can't reach All approvers, since approvers are known only once a request needs them. Add a user or email address to test this channel."
          : `No ${input.channelType} recipients could be resolved in this scope`
      };
    }

    // Last, so a rejected config or an unresolvable recipient doesn't spend the window.
    const cooldown = await this.alertChannelTestCooldownCache.claim({
      orgId: input.actor.org.id,
      actorId: input.actor.principal.id,
      channelType: input.channelType
    });
    if (!cooldown.claimed) {
      return { rateLimited: { retryAfterSeconds: cooldown.retryAfterSeconds }, success: false };
    }

    const payload = this.buildTestPayload(input, projectId, provider);
    const channel = { id: TEST_CHANNEL_ID, orgId: input.actor.org.id, projectId, alertId: input.alertId ?? null };

    try {
      return await this.deliver(sender, { channel, config, payload }, recipients);
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_LENGTH);
      logger.info(
        { channelType: input.channelType, error },
        `Alert channel test delivery failed [channelType=${input.channelType}] [orgId=${input.actor.org.id}]`
      );
      return { success: false, error };
    }
  }

  // eslint-disable-next-line class-methods-use-this
  private async deliver(
    sender: TAlertChannelSender,
    send: Omit<Parameters<TAlertChannelSender["send"]>[0], "recipients">,
    recipients: TAlertRecipient[]
  ): Promise<TSendOutcome> {
    if (!sender.directed) {
      const result = await sender.send(send);
      if (!result.success) return { success: false, error: result.error ?? "Delivery failed" };
      return { success: true, deliveredTo: 1, ...(result.error ? { error: result.error } : {}) };
    }

    const batches = getRecipientBatches(send.config, recipients);
    const results = await Promise.all(batches.map((batch) => sender.send({ ...send, recipients: batch })));
    const deliveredTo = batches.reduce(
      (total, batch, i) =>
        total + (results[i].success ? batch.length - (results[i].rejectedRecipients?.length ?? 0) : 0),
      0
    );
    if (deliveredTo === 0) {
      return { success: false, error: results.find((result) => result.error)?.error ?? "Delivery failed" };
    }
    if (deliveredTo < recipients.length) {
      return {
        success: true,
        deliveredTo,
        error: `${recipients.length - deliveredTo} of ${recipients.length} recipients didn't receive the test`
      };
    }
    return { success: true, deliveredTo };
  }

  // Generic sample data at info severity, so a test never pages an on-call rotation the way a real alert would.
  private buildTestPayload(
    input: TTestAlertChannelInput,
    projectId: string | null,
    provider: TResourceAlertProvider
  ): TAlertPayload {
    const orgId = input.actor.org.id;
    // Only a provider with its own webhook source sees the caller's alert id; the rest get a random one.
    const alertId = (provider.getWebhookSource ? input.alertId : undefined) ?? crypto.randomUUID();
    const resourceId = provider.getWebhookSource ? input.resourceId : undefined;
    const webhookSource = provider.getWebhookSource?.({ alertId, resourceId });
    const trimmedDescription = provider.sendsAlertDescription ? input.description?.trim() : undefined;

    return {
      alert: {
        id: alertId,
        name: TEST_ALERT_NAME,
        orgId,
        ...(projectId ? { projectId } : {}),
        resourceType: "alert.channel.test",
        ...(webhookSource && resourceId ? { resourceId } : {}),
        ...(trimmedDescription ? { description: trimmedDescription } : {}),
        viewUrl: this.siteUrl ?? ""
      },
      ...(webhookSource ? { webhookSource } : {}),
      eventKey: "alert.channel.test",
      eventLabel: "Test",
      webhookType: "com.infisical.alert.channel.test",
      resourceKind: "Channel",
      resourceOwnerKind: "resource",
      severity: "info",
      summary: "This is a test notification from Infisical, showing how a real alert will look",
      items: TEST_ITEMS
    };
  }
}
