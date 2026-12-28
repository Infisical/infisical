import { TTransaction } from "@app/domains/lib/transactions";

import type { TChannelRecipientRecord } from "../models/channel-recipients";
import { AlertPrincipalType } from "../models/enums";
import type { TChannelRecipientInput } from "../services/alert-channels/service";
import type {
  TAlertRecipientTransaction,
  TRecipientResolveScope
} from "../services/alert-recipients/alert-recipient-transaction";
import type { TAlertRecipientService } from "../services/alert-recipients/service";
import type { TAlertRecipient } from "../services/dependencies";

type TCallContext = { transaction: TTransaction | null };

// Records every cleanup with the transaction it ran in (`transaction` is null outside one). A group's deleted-group
// cleanup is recorded when it is prepared and again, in `finalizedGroupCleanups`, when the returned function runs.
export class FakeAlertRecipientService implements TAlertRecipientService {
  readonly deletedByPrincipals: (TCallContext & {
    principalType: AlertPrincipalType;
    principalIds: string[];
  })[] = [];

  readonly pruned: (TCallContext & { userIds?: string[]; groupIds?: string[] })[] = [];

  readonly preparedGroupCleanups: (TCallContext & { groupId: string })[] = [];

  readonly finalizedGroupCleanups: (TCallContext & { groupId: string })[] = [];

  readonly scopeFilters: (TCallContext & { scope: TRecipientResolveScope; recipients: TChannelRecipientInput[] })[] =
    [];

  readonly outOfScopeSweeps: { limit: number; budgetMs: number }[] = [];

  // How many times a sweep's caller advanced past what it found.
  sweepAdvances = 0;

  // What findOutOfScopeUserRecipients answers, capped at the call's limit.
  outOfScopeUserRecipients: { orgId: string; userId: string }[] = [];

  // What resolveMany answers per channel; a channel not listed resolves to nobody.
  resolved = new Map<string, TAlertRecipient[]>();

  // User ids filterInScope drops; every other recipient is in scope.
  outOfScopeUserIds = new Set<string>();

  resolveMany = async (
    recipientsByChannel: Map<string, TChannelRecipientRecord[]>
  ): Promise<Map<string, TAlertRecipient[]>> =>
    new Map([...recipientsByChannel.keys()].map((channelId) => [channelId, this.resolved.get(channelId) ?? []]));

  findOutOfScopeUserRecipients = async (input: { limit: number; budgetMs: number }) => {
    this.outOfScopeSweeps.push(input);
    return {
      recipients: this.outOfScopeUserRecipients.slice(0, input.limit),
      advance: async () => {
        this.sweepAdvances += 1;
      }
    };
  };

  filterInScope = async (scope: TRecipientResolveScope, recipients: TChannelRecipientInput[]) => {
    this.scopeFilters.push({ transaction: null, scope, recipients });
    return recipients.filter(
      (recipient) =>
        !(recipient.principalType === AlertPrincipalType.User && this.outOfScopeUserIds.has(recipient.principalId))
    );
  };

  within = (tx: TTransaction): TAlertRecipientTransaction => this.view(tx);

  private view(transaction: TTransaction | null): TAlertRecipientTransaction {
    const context = { transaction };
    return {
      deleteByPrincipals: async (input) => {
        this.deletedByPrincipals.push({ ...context, ...input });
      },
      pruneOutOfScope: async (input) => {
        this.pruned.push({ ...context, ...input });
      },
      prepareDeletedGroupCleanup: async (groupId) => {
        this.preparedGroupCleanups.push({ ...context, groupId });
        return async () => {
          this.finalizedGroupCleanups.push({ ...context, groupId });
        };
      }
    };
  }
}
