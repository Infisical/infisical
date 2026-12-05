import type { TActorContext } from "@app/domains/lib/actor-context";
import { TTransaction } from "@app/domains/lib/transactions";

import { Alert } from "../../models/alert";
import { AlertChannelType, AlertPrincipalType } from "../../models/enums";
import { TAlertChannelInput, TChannelRecipientInput } from "../alerts/service";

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
