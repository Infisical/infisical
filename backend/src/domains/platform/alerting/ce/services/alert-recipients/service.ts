import { TTransaction } from "@app/domains/lib/transactions";

import { TChannelRecipientRecord } from "../../models/channel-recipients";
import { AlertPrincipalType } from "../../models/enums";
import { TChannelRecipientInput } from "../alerts/service";
import { TAlertRecipient } from "../dependencies";

export type TRecipientResolveScope = { orgId: string; projectId?: string | null };

// Cleanup when principals lose access, in the caller's transaction so it reads the removal before it commits.
// Safe to call unconditionally: a principal that still has access keeps its rows.
export type TAlertRecipientTransaction = {
  deleteByPrincipals(input: { principalType: AlertPrincipalType; principalIds: string[] }): Promise<void>;
  // Drops user and group recipients no longer in their channel's scope (group members expanded first), and disables
  // directed channels left with none.
  pruneOutOfScope(input: { userIds?: string[]; groupIds?: string[] }): Promise<void>;
  // Reads the group's members before it is deleted (the delete cascades them away), and returns the cleanup to run
  // once the group row is gone: it drops the group's own rows and prunes the members that lost access with it.
  prepareDeletedGroupCleanup(groupId: string): Promise<() => Promise<void>>;
  filterInScope(scope: TRecipientResolveScope, recipients: TChannelRecipientInput[]): Promise<TChannelRecipientInput[]>;
};

// Who a channel's recipients are at send time.
export type TAlertRecipientService = {
  // Each channel's recipients resolved to addresses, out-of-scope principals and unverified email domains dropped.
  resolveMany(
    recipientsByChannel: Map<string, TChannelRecipientRecord[]>,
    scope: TRecipientResolveScope
  ): Promise<Map<string, TAlertRecipient[]>>;
  // User recipients pruneOutOfScope would drop, with the channel's org, for the sweep to hand back to it. Pages
  // through the recipient rows from the replica, stopping at `limit` results or when `budgetMs` runs out.
  findOutOfScopeUserRecipients(input: {
    limit: number;
    budgetMs: number;
  }): Promise<{ orgId: string; userId: string }[]>;
  // For recipient lists carried in from outside Alerting, which can name someone who has since left the scope: an
  // out-of-scope user, group or project id is dropped rather than failing the write.
  filterInScope(scope: TRecipientResolveScope, recipients: TChannelRecipientInput[]): Promise<TChannelRecipientInput[]>;
  within(tx: TTransaction): TAlertRecipientTransaction;
};
