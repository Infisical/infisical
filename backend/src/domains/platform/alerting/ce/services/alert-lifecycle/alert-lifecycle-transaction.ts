import { TTransactionRunner } from "@app/domains/lib/transactions";

import { Alert } from "../../models/alert";
import { AlertChannelType, AlertPrincipalType } from "../../models/enums";
import { TAlertChannelService, TChannelRecipientInput } from "../alert-channels/service";
import { TAlertRecipientTransaction } from "../alert-recipients/alert-recipient-transaction";
import { TAlertingStores, TAlertSelector } from "../dependencies";
import { applyAlertWritePlan, deleteSelectedAlerts, TAlertWritePlan } from "../helpers/alert-writes";

// An alert write that passed every check, with its channel configs already encrypted. Its contents belong to
// Alerting: a caller only hands it back to applyPreparedAlert inside its own transaction.
declare const PREPARED_ALERT: unique symbol;
export type TPreparedAlert = { readonly [PREPARED_ALERT]: true };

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

const preparedPlans = new WeakMap<TPreparedAlert, TAlertWritePlan>();

export const toPrepared = (plan: TAlertWritePlan): TPreparedAlert => {
  const prepared = Object.freeze({}) as TPreparedAlert;
  preparedPlans.set(prepared, plan);
  return prepared;
};

const planOf = (prepared: TPreparedAlert): TAlertWritePlan => {
  const plan = preparedPlans.get(prepared);
  if (!plan) throw new Error("applyPreparedAlert takes only what a prepare method returned");
  return plan;
};

const resourceSelector = ({
  orgId,
  projectId,
  resourceType,
  resourceId
}: TAlertResourceRef & { orgId: string; projectId?: string }): TAlertSelector => ({
  resourceType,
  resourceIds: [resourceId],
  orgId,
  ...(projectId ? { projectId } : {})
});

const copyAlerts = async (
  stores: TAlertingStores,
  {
    resourceType,
    projectId,
    fromResourceId,
    toResourceId
  }: { resourceType: string; projectId: string; fromResourceId: string; toResourceId: string }
) => {
  const alerts = await stores.alertStore.listBySelector({ resourceType, resourceIds: [fromResourceId], projectId });
  if (alerts.length === 0) return;

  const channelsById = new Map(
    (await stores.alertChannelStore.listByAlertIds(alerts.map((alert) => alert.id))).map((channel) => [
      channel.id,
      channel
    ])
  );
  for (const alert of alerts) {
    const copies = alert.channelIds.flatMap((id) => {
      const channel = channelsById.get(id);
      return channel ? [channel.copy()] : [];
    });
    // eslint-disable-next-line no-await-in-loop -- one transaction connection; writes are serial
    const copied = await stores.alertStore.create(
      alert.copyTo(
        toResourceId,
        copies.map((channel) => channel.id)
      )
    );
    for (const channel of copies) {
      // eslint-disable-next-line no-await-in-loop -- one transaction connection; writes are serial
      await stores.alertChannelStore.create(channel, copied.id);
    }
  }
};

// Every method runs on the caller's transaction through the runner it was built with.
export class AlertLifecycleTransaction implements TAlertLifecycleTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAlertingStores>,
    private readonly alertChannelService: Pick<TAlertChannelService, "applyChange">,
    private readonly recipients: Pick<TAlertRecipientTransaction, "filterInScope">
  ) {}

  async applyPreparedAlert(prepared: TPreparedAlert): Promise<void> {
    const plan = planOf(prepared);
    await this.transactionRunner.run(({ stores }) => applyAlertWritePlan(stores, this.alertChannelService, plan));
  }

  deleteAlertsForResource(input: TAlertResourceRef & { orgId: string; projectId?: string }): Promise<number> {
    return this.transactionRunner.run(({ stores }) =>
      deleteSelectedAlerts(stores, resourceSelector(input), { keepSlackMessages: true })
    );
  }

  deleteAlertsForDeletedResource({ resourceType, resourceId }: TAlertResourceRef): Promise<number> {
    return this.transactionRunner.run(({ stores }) =>
      deleteSelectedAlerts(stores, { resourceType, resourceIds: [resourceId] }, { keepSlackMessages: true })
    );
  }

  async deleteAlertsForDeletedResources(input: { resourceType: string; resourceIds: string[] }): Promise<number> {
    if (input.resourceIds.length === 0) return 0;
    return this.transactionRunner.run(({ stores }) => deleteSelectedAlerts(stores, input, { keepSlackMessages: true }));
  }

  async deleteAlertsByIds(alertIds: string[]): Promise<number> {
    if (alertIds.length === 0) return 0;
    return this.transactionRunner.run(({ stores }) => deleteSelectedAlerts(stores, { ids: alertIds }));
  }

  moveAlertsToResource(input: { resourceType: string; fromResourceId: string; toResourceId: string }): Promise<void> {
    return this.transactionRunner.run(({ stores }) => stores.alertStore.moveToResource(input));
  }

  // Channel configs are copied still encrypted, which is only valid because both resources share the project's key,
  // so only that project's alerts are copied.
  copyAlertsToResource(input: {
    resourceType: string;
    projectId: string;
    fromResourceId: string;
    toResourceId: string;
  }): Promise<void> {
    return this.transactionRunner.run(({ stores }) => copyAlerts(stores, input));
  }

  listResourceIds(input: { resourceType: string; afterResourceId?: string; limit: number }): Promise<string[]> {
    return this.transactionRunner.run(({ stores }) => stores.alertStore.listResourceIds(input));
  }

  listAlertsForResourceTypeForUpdate(input: { resourceType: string; projectId: string }): Promise<Alert[]> {
    return this.transactionRunner.run(({ stores }) => stores.alertStore.listByResourceTypeForUpdate(input));
  }

  listRecipientsForResources(
    input: TRecipientsForResourcesInput
  ): Promise<{ resourceId: string; principalId: string }[]> {
    return this.transactionRunner.run(({ stores }) => stores.alertStore.listRecipientsForResources(input));
  }

  filterRecipientsInScope(
    scope: TRecipientScopeInput,
    recipients: TChannelRecipientInput[]
  ): Promise<TChannelRecipientInput[]> {
    return this.recipients.filterInScope(scope, recipients);
  }
}
