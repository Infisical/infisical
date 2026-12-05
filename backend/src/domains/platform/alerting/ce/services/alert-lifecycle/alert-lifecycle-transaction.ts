import { TTransactionRunner } from "@app/domains/lib/transactions";

import { Alert } from "../../models/alert";
import { TAlertChannelService } from "../alert-channels/service";
import { TAlertRecipientTransaction } from "../alert-recipients/service";
import { TChannelRecipientInput } from "../alerts/service";
import { TAlertingStores, TAlertSelector } from "../dependencies";
import { applyAlertWritePlan, deleteSelectedAlerts, TAlertWritePlan } from "../helpers/alert-writes";
import type {
  TAlertLifecycleTransaction,
  TAlertResourceRef,
  TPreparedAlert,
  TRecipientScopeInput,
  TRecipientsForResourcesInput
} from "./service";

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
