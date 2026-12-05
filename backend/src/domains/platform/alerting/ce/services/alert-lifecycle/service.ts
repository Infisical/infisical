import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { ActorType } from "@app/lib/auth/actor-types";

import { Alert } from "../../models/alert";
import { AlertChannel } from "../../models/alert-channel";
import { ChannelRecipients } from "../../models/channel-recipients";
import { AlertChannelType, AlertPrincipalType } from "../../models/enums";
import { TAlertChannelService } from "../alert-channels/service";
import { TAlertRecipientService } from "../alert-recipients/service";
import { TAlertChannelInput, TChannelRecipientInput } from "../alerts/service";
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
import { AlertLifecycleTransaction, toPrepared } from "./alert-lifecycle-transaction";

// An alert write that passed every check, with its channel configs already encrypted. Its contents belong to
// Alerting: a caller only hands it back to applyPreparedAlert inside its own transaction.
declare const PREPARED_ALERT: unique symbol;
export type TPreparedAlert = { readonly [PREPARED_ALERT]: true };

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

export type TAlertResourceRef = { resourceType: string; resourceId: string };

export type TRecipientsForResourcesInput = {
  resourceType: string;
  resourceIds: string[];
  channelType: AlertChannelType;
  principalType: AlertPrincipalType;
};

export type TRecipientScopeInput = { orgId: string; projectId?: string | null };

// What a product may do inside its own transaction, as part of creating, moving or deleting its resources. No KMS
// call and no network: anything that needs one was done by a prepare method before the transaction.
export type TAlertLifecycleTransaction = {
  applyPreparedAlert(prepared: TPreparedAlert): Promise<void>;
  // Alerts on the resource in this org (and project, when given). Slack messages that may still need an update are
  // kept, detached. Returns how many were deleted.
  deleteAlertsForResource(input: TAlertResourceRef & { orgId: string; projectId?: string }): Promise<number>;
  // For a resource whose row is gone, in every org.
  deleteAlertsForDeletedResource(input: TAlertResourceRef): Promise<number>;
  deleteAlertsForDeletedResources(input: { resourceType: string; resourceIds: string[] }): Promise<number>;
  // For alerts that name a deleted resource in their condition rather than in resourceId.
  deleteAlertsByIds(alertIds: string[]): Promise<number>;
  // For a resource recreated under a new id: its alerts and their history follow it.
  moveAlertsToResource(input: { resourceType: string; fromResourceId: string; toResourceId: string }): Promise<void>;
  // For a resource recreated under a new id while the original stays, in the same project.
  copyAlertsToResource(input: {
    resourceType: string;
    projectId: string;
    fromResourceId: string;
    toResourceId: string;
  }): Promise<void>;
  listResourceIds(input: { resourceType: string; afterResourceId?: string; limit: number }): Promise<string[]>;
  // Locked in id order for the rest of the transaction, so the caller can decide from each condition which to delete.
  listAlertsForResourceTypeForUpdate(input: { resourceType: string; projectId: string }): Promise<Alert[]>;
  listRecipientsForResources(
    input: TRecipientsForResourcesInput
  ): Promise<{ resourceId: string; principalId: string }[]>;
  // The recipients still in the scope, read in the transaction.
  filterRecipientsInScope(
    scope: TRecipientScopeInput,
    recipients: TChannelRecipientInput[]
  ): Promise<TChannelRecipientInput[]>;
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
    scope: TRecipientScopeInput,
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
    scope: TRecipientScopeInput,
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
