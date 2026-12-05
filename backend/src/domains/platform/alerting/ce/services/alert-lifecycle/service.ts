import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { ActorType } from "@app/lib/auth/actor-types";

import { Alert } from "../../models/alert";
import { AlertChannel } from "../../models/alert-channel";
import { ChannelRecipients } from "../../models/channel-recipients";
import { AlertChannelType } from "../../models/enums";
import { TAlertChannelService, TAlertChannelInput, TChannelRecipientInput } from "../alert-channels/service";
import { TRecipientResolveScope } from "../alert-recipients/alert-recipient-transaction";
import { TAlertRecipientService } from "../alert-recipients/service";
import { TAlertChannelCiphers, TAlertChannelStore, TAlertingStores, TAlertStore } from "../dependencies";
import {
  channelsWithRecipients,
  parseAlertCondition,
  planAlertCreate,
  prepareAlertCreate,
  prepareAlertUpdate,
  TAlertWriteDeps
} from "../helpers/alert-writes";
import { TAlertProviderRegistry } from "../provider-registry/registry";
import {
  AlertLifecycleTransaction,
  TAlertLifecycleTransaction,
  TAlertResourceRef,
  toPrepared,
  TPreparedAlert,
  TRecipientsForResourcesInput
} from "./alert-lifecycle-transaction";

// The alert a product keeps on one of its own resources, set in full each time. `channels` is the alert's complete
// list, or the recipients of its channels of one type, which leaves every other channel as it is.
export type TPrepareAlertForResourceInput = {
  actor: TActorContext;
  resourceType: string;
  resourceId: string;
  projectId: string;
  eventType: string;
  name: string;
  channels:
    | { replaceAll: TAlertChannelInput[] }
    | { replaceRecipients: { channelType: AlertChannelType; recipients: TChannelRecipientInput[] } };
};

// For a resource being created: the caller has already checked the actor may create it and that it is in scope.
export type TPrepareAlertForNewResourceInput = {
  actor: TActorContext;
  resourceType: string;
  resourceId: string;
  projectId: string;
  eventType: string;
  name: string;
  channels: TAlertChannelInput[];
};

// An alert nobody asked for, built as the platform: emails project-wide recipients resolved at send time.
export type TPrepareDefaultAlertInput = {
  orgId: string;
  projectId: string;
  resourceType: string;
  resourceId: string;
  eventType: string;
  name: string;
  recipients: TChannelRecipientInput[];
};

// Alerts that products keep on their own resources, and the reaping of alerts whose resource is gone.
export type TAlertLifecycleService = {
  prepareAlertForResource(input: TPrepareAlertForResourceInput): Promise<TPreparedAlert>;
  prepareAlertForNewResource(input: TPrepareAlertForNewResourceInput): Promise<TPreparedAlert>;
  prepareDefaultAlert(input: TPrepareDefaultAlertInput): Promise<TPreparedAlert>;
  // Each in a transaction of its own.
  deleteAlertsForResource(input: TAlertResourceRef & { orgId: string; projectId?: string }): Promise<number>;
  deleteAlertsForDeletedResource(input: TAlertResourceRef): Promise<number>;
  deleteAlertsForDeletedResources(input: { resourceType: string; resourceIds: string[] }): Promise<number>;
  // A page of the resource ids alerts of this type are bound to, in order. An owner pages to the end to find the ones
  // it deleted.
  listResourceIds(input: { resourceType: string; afterResourceId?: string; limit: number }): Promise<string[]>;
  listRecipientsForResources(
    input: TRecipientsForResourcesInput
  ): Promise<{ resourceId: string; principalId: string }[]>;
  filterRecipientsInScope(
    scope: TRecipientResolveScope,
    recipients: TChannelRecipientInput[]
  ): Promise<TChannelRecipientInput[]>;
  within(tx: TTransaction): TAlertLifecycleTransaction;
};

export class AlertLifecycleService implements TAlertLifecycleService {
  private readonly writeDeps: TAlertWriteDeps;

  constructor(
    private readonly transactionRunner: TTransactionRunner<TAlertingStores>,
    private readonly alertStore: TAlertStore,
    private readonly alertChannelStore: TAlertChannelStore,
    private readonly registry: TAlertProviderRegistry,
    private readonly ciphers: TAlertChannelCiphers,
    private readonly alertChannelService: TAlertChannelService,
    private readonly alertRecipientService: Pick<TAlertRecipientService, "filterInScope" | "within">
  ) {
    this.writeDeps = { registry, ciphers, alertStore, alertChannelService };
  }

  // Creates or updates the alert, with every check the alert API runs. Nothing is written here.
  async prepareAlertForResource(input: TPrepareAlertForResourceInput): Promise<TPreparedAlert> {
    const { resourceType, resourceId, projectId, eventType, name, channels, actor } = input;
    // The primary: a replica that has not yet seen a new alert would send a second create into the unique index.
    const [existing] = await this.alertStore.listBySelector(
      { resourceType, resourceIds: [resourceId] },
      { readFrom: ReadFrom.Primary }
    );
    const existingChannels = existing
      ? await this.alertChannelStore.listByAlertId(existing.id, { readFrom: ReadFrom.Primary })
      : [];
    const alertChannels =
      "replaceAll" in channels
        ? channels.replaceAll
        : channelsWithRecipients(existingChannels, channels.replaceRecipients);

    if (existing) {
      const { plan } = await prepareAlertUpdate(
        this.writeDeps,
        existing,
        existingChannels,
        this.registry.require(resourceType),
        { name, channels: alertChannels, actor }
      );
      return toPrepared(plan);
    }
    const { plan } = await prepareAlertCreate(this.writeDeps, {
      name,
      resourceType,
      resourceId,
      eventType,
      condition: null,
      projectId,
      channels: alertChannels,
      actor
    });
    return toPrepared(plan);
  }

  // The resource doesn't exist yet, so nothing here can check the caller's permission on it or that it's in scope:
  // the caller does both first.
  async prepareAlertForNewResource({
    resourceType,
    resourceId,
    projectId,
    eventType,
    name,
    channels,
    actor
  }: TPrepareAlertForNewResourceInput): Promise<TPreparedAlert> {
    const provider = this.registry.require(resourceType);
    const event = this.registry.requireEvent(provider, eventType);
    const condition = parseAlertCondition(event, null);
    const { plan } = await planAlertCreate(this.writeDeps, provider, event, condition, projectId, {
      name,
      resourceType,
      resourceId,
      eventType,
      channels,
      actor
    });
    return toPrepared(plan);
  }

  // Built as the platform, so none of a user's permission or recipient checks apply: nobody asked for this alert,
  // and its recipients are project-wide principals that resolve at send time.
  async prepareDefaultAlert({
    orgId,
    projectId,
    resourceType,
    resourceId,
    eventType,
    name,
    recipients
  }: TPrepareDefaultAlertInput): Promise<TPreparedAlert> {
    const provider = this.registry.require(resourceType);
    const event = this.registry.requireEvent(provider, eventType);
    const cipher = await this.ciphers.forScope({ orgId, projectId });

    const channel = AlertChannel.create({
      orgId,
      projectId,
      name: "Email",
      channelType: AlertChannelType.Email,
      encryptedConfig: cipher.encrypt({}),
      workflowIntegrationId: null,
      enabled: true,
      createdByActorId: null,
      createdByActorType: ActorType.PLATFORM,
      recipients: ChannelRecipients.restore(recipients)
    });
    const alert = Alert.create({
      orgId,
      projectId,
      resourceType,
      resourceId,
      eventType,
      triggerType: event.triggerType,
      name,
      condition: null,
      enabled: true,
      createdByActorId: null,
      createdByActorType: ActorType.PLATFORM,
      channelIds: [channel.id]
    });
    return toPrepared({
      kind: "create",
      alert,
      channels: [channel],
      limitedPerResource: Boolean(resourceId && provider.supportsMultipleAlertsPerEvent),
      resourceName: null
    });
  }

  deleteAlertsForResource(input: TAlertResourceRef & { orgId: string; projectId?: string }): Promise<number> {
    return this.transactionRunner.run(({ tx }) => this.within(tx).deleteAlertsForResource(input));
  }

  deleteAlertsForDeletedResource(input: TAlertResourceRef): Promise<number> {
    return this.transactionRunner.run(({ tx }) => this.within(tx).deleteAlertsForDeletedResource(input));
  }

  async deleteAlertsForDeletedResources(input: { resourceType: string; resourceIds: string[] }): Promise<number> {
    if (input.resourceIds.length === 0) return 0;
    return this.transactionRunner.run(({ tx }) => this.within(tx).deleteAlertsForDeletedResources(input));
  }

  listResourceIds(input: { resourceType: string; afterResourceId?: string; limit: number }): Promise<string[]> {
    return this.alertStore.listResourceIds(input);
  }

  listRecipientsForResources(
    input: TRecipientsForResourcesInput
  ): Promise<{ resourceId: string; principalId: string }[]> {
    return this.alertStore.listRecipientsForResources(input);
  }

  filterRecipientsInScope(
    scope: TRecipientResolveScope,
    recipients: TChannelRecipientInput[]
  ): Promise<TChannelRecipientInput[]> {
    return this.alertRecipientService.filterInScope(scope, recipients);
  }

  within(tx: TTransaction): TAlertLifecycleTransaction {
    return new AlertLifecycleTransaction(
      this.transactionRunner.within(tx),
      this.alertChannelService,
      this.alertRecipientService.within(tx)
    );
  }
}
