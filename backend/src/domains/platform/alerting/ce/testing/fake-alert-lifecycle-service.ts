import { TTransaction } from "@app/domains/lib/transactions";

import type { Alert } from "../models/alert";
import { AlertPrincipalType } from "../models/enums";
import type { TChannelRecipientInput } from "../services/alert-channels/service";
import type {
  TAlertLifecycleTransaction,
  TAlertResourceRef,
  TPreparedAlert,
  TRecipientsForResourcesInput
} from "../services/alert-lifecycle/alert-lifecycle-transaction";
import type {
  TAlertLifecycleService,
  TPrepareAlertForNewResourceInput,
  TPrepareAlertForResourceInput,
  TPrepareDefaultAlertInput
} from "../services/alert-lifecycle/service";
import type { TRecipientResolveScope } from "../services/alert-recipients/alert-recipient-transaction";

type TCallContext = { transaction: TTransaction | null };

export type TFakePreparedAlert =
  | { kind: "resource"; input: TPrepareAlertForResourceInput }
  | { kind: "new-resource"; input: TPrepareAlertForNewResourceInput }
  | { kind: "default"; input: TPrepareDefaultAlertInput };

// Records every call with the transaction it ran in (`transaction` is null outside one). The resource ids alerts are
// bound to are kept like the store keeps them: seed them with `seedResourceIds`, and deleting, moving and copying
// change them, so a sweep that pages through `listResourceIds` behaves as it would against the real service.
export class FakeAlertLifecycleService implements TAlertLifecycleService {
  readonly prepared: TFakePreparedAlert[] = [];

  readonly applied: (TCallContext & { prepared: TFakePreparedAlert })[] = [];

  readonly deletedForResource: (TCallContext & TAlertResourceRef & { orgId: string; projectId?: string })[] = [];

  readonly deletedForDeletedResource: (TCallContext & TAlertResourceRef)[] = [];

  readonly deletedForDeletedResources: (TCallContext & { resourceType: string; resourceIds: string[] })[] = [];

  readonly deletedByIds: (TCallContext & { alertIds: string[] })[] = [];

  readonly moves: (TCallContext & { resourceType: string; fromResourceId: string; toResourceId: string })[] = [];

  readonly copies: (TCallContext & {
    resourceType: string;
    projectId: string;
    fromResourceId: string;
    toResourceId: string;
  })[] = [];

  readonly resourceIdPages: { resourceType: string; afterResourceId?: string; limit: number }[] = [];

  readonly recipientScopeFilters: (TCallContext & {
    scope: TRecipientResolveScope;
    recipients: TChannelRecipientInput[];
  })[] = [];

  // What listRecipientsForResources answers, filtered by the resource ids a call asks for.
  recipientRows: { resourceId: string; principalId: string }[] = [];

  alertsForUpdate: Alert[] = [];

  // User ids filterRecipientsInScope drops; every other recipient is in scope.
  outOfScopeUserIds = new Set<string>();

  // Every prepare method refuses with this, as the real one does when a check fails.
  prepareFailure: Error | null = null;

  private readonly resourceIdsByType = new Map<string, Set<string>>();

  private readonly preparedByHandle = new WeakMap<TPreparedAlert, TFakePreparedAlert>();

  seedResourceIds(resourceType: string, resourceIds: string[]): this {
    const ids = this.resourceIdsByType.get(resourceType) ?? new Set<string>();
    resourceIds.forEach((id) => ids.add(id));
    this.resourceIdsByType.set(resourceType, ids);
    return this;
  }

  prepareAlertForResource = async (input: TPrepareAlertForResourceInput): Promise<TPreparedAlert> =>
    this.prepare({ kind: "resource", input });

  prepareAlertForNewResource = async (input: TPrepareAlertForNewResourceInput): Promise<TPreparedAlert> =>
    this.prepare({ kind: "new-resource", input });

  prepareDefaultAlert = async (input: TPrepareDefaultAlertInput): Promise<TPreparedAlert> =>
    this.prepare({ kind: "default", input });

  deleteAlertsForResource = (input: TAlertResourceRef & { orgId: string; projectId?: string }) =>
    this.view(null).deleteAlertsForResource(input);

  deleteAlertsForDeletedResource = (input: TAlertResourceRef) => this.view(null).deleteAlertsForDeletedResource(input);

  deleteAlertsForDeletedResources = (input: { resourceType: string; resourceIds: string[] }) =>
    this.view(null).deleteAlertsForDeletedResources(input);

  listResourceIds = (input: { resourceType: string; afterResourceId?: string; limit: number }) =>
    this.view(null).listResourceIds(input);

  listRecipientsForResources = (input: TRecipientsForResourcesInput) =>
    this.view(null).listRecipientsForResources(input);

  filterRecipientsInScope = (scope: TRecipientResolveScope, recipients: TChannelRecipientInput[]) =>
    this.view(null).filterRecipientsInScope(scope, recipients);

  within = (tx: TTransaction): TAlertLifecycleTransaction => this.view(tx);

  // The prepared alerts the test's code applied, in order.
  appliedAlerts(): TFakePreparedAlert[] {
    return this.applied.map(({ prepared }) => prepared);
  }

  private prepare(alert: TFakePreparedAlert): TPreparedAlert {
    if (this.prepareFailure) throw this.prepareFailure;
    this.prepared.push(alert);
    const handle = Object.freeze({}) as TPreparedAlert;
    this.preparedByHandle.set(handle, alert);
    return handle;
  }

  private view(transaction: TTransaction | null): TAlertLifecycleTransaction {
    const context = { transaction };
    return {
      applyPreparedAlert: async (prepared) => {
        const found = this.preparedByHandle.get(prepared);
        if (!found) throw new Error("applyPreparedAlert takes only what a prepare method returned");
        this.applied.push({ ...context, prepared: found });
      },
      deleteAlertsForResource: async (input) => {
        this.deletedForResource.push({ ...context, ...input });
        return this.forget(input.resourceType, [input.resourceId]);
      },
      deleteAlertsForDeletedResource: async (input) => {
        this.deletedForDeletedResource.push({ ...context, ...input });
        return this.forget(input.resourceType, [input.resourceId]);
      },
      deleteAlertsForDeletedResources: async (input) => {
        if (input.resourceIds.length === 0) return 0;
        this.deletedForDeletedResources.push({ ...context, ...input });
        return this.forget(input.resourceType, input.resourceIds);
      },
      deleteAlertsByIds: async (alertIds) => {
        if (alertIds.length === 0) return 0;
        this.deletedByIds.push({ ...context, alertIds });
        return alertIds.length;
      },
      moveAlertsToResource: async (input) => {
        this.moves.push({ ...context, ...input });
        this.forget(input.resourceType, [input.fromResourceId]);
        this.seedResourceIds(input.resourceType, [input.toResourceId]);
      },
      copyAlertsToResource: async (input) => {
        this.copies.push({ ...context, ...input });
        if (this.resourceIdsByType.get(input.resourceType)?.has(input.fromResourceId)) {
          this.seedResourceIds(input.resourceType, [input.toResourceId]);
        }
      },
      listResourceIds: async (input) => {
        this.resourceIdPages.push(input);
        return [...(this.resourceIdsByType.get(input.resourceType) ?? [])]
          .sort()
          .filter((id) => input.afterResourceId === undefined || id > input.afterResourceId)
          .slice(0, input.limit);
      },
      listAlertsForResourceTypeForUpdate: async () => this.alertsForUpdate,
      listRecipientsForResources: async ({ resourceIds }) =>
        this.recipientRows.filter((row) => resourceIds.includes(row.resourceId)),
      filterRecipientsInScope: async (scope, recipients) => {
        this.recipientScopeFilters.push({ ...context, scope, recipients });
        return recipients.filter(
          (recipient) =>
            !(recipient.principalType === AlertPrincipalType.User && this.outOfScopeUserIds.has(recipient.principalId))
        );
      }
    };
  }

  private forget(resourceType: string, resourceIds: string[]): number {
    const ids = this.resourceIdsByType.get(resourceType);
    if (!ids) return 0;
    return resourceIds.filter((id) => ids.delete(id)).length;
  }
}
