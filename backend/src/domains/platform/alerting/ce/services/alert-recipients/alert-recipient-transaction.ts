import { TTransactionRunner } from "@app/domains/lib/transactions";

import { AlertPrincipalType } from "../../models/enums";
import { TChannelRecipientInput } from "../alerts/service";
import { TAlertGroupMemberLookup, TAlertingStores, TAlertMembershipLookup } from "../dependencies";
import { idsOfType, keepInScope, NO_PRINCIPALS, reachScopesOf } from "./scope-checks";
import type { TAlertRecipientTransaction, TRecipientResolveScope } from "./service";

export class AlertRecipientTransaction implements TAlertRecipientTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAlertingStores>,
    private readonly membership: ReturnType<TAlertMembershipLookup["within"]>,
    private readonly groupMembers: ReturnType<TAlertGroupMemberLookup["within"]>
  ) {}

  async deleteByPrincipals(input: { principalType: AlertPrincipalType; principalIds: string[] }): Promise<void> {
    if (!input.principalIds.length) return;
    await this.transactionRunner.run(({ stores }) => stores.alertChannelStore.deleteRecipientsByPrincipals(input));
  }

  // A user row can be backed solely by a group (the picker offers group-inherited members), so a group's members are
  // re-checked with it.
  async pruneOutOfScope({ userIds = [], groupIds = [] }: { userIds?: string[]; groupIds?: string[] }): Promise<void> {
    const allUserIds = new Set(userIds);
    const uniqueGroupIds = [...new Set(groupIds)];
    if (!allUserIds.size && !uniqueGroupIds.length) return;

    if (uniqueGroupIds.length) {
      (await this.groupMembers.listUserIdsByGroupIds(uniqueGroupIds)).forEach((members) =>
        members.forEach((userId) => allUserIds.add(userId))
      );
    }

    const principals = [
      ...(allUserIds.size ? [{ principalType: AlertPrincipalType.User, principalIds: [...allUserIds] }] : []),
      ...(uniqueGroupIds.length ? [{ principalType: AlertPrincipalType.Group, principalIds: uniqueGroupIds }] : [])
    ];
    const rows = await this.transactionRunner.run(({ stores }) =>
      stores.alertChannelStore.listRecipientsByPrincipals(principals)
    );
    if (!rows.length) return;

    const { scopes, stillReaches } = reachScopesOf(rows);
    const reach = await this.membership.findPrincipalsStillReaching({ scopes });
    const outOfScope = rows.filter((row) => !stillReaches(reach, row));
    if (!outOfScope.length) return;
    await this.transactionRunner.run(({ stores }) => stores.alertChannelStore.deleteRecipients(outOfScope));
  }

  // principalId carries no foreign key, so nothing cascades the group's own rows away.
  async prepareDeletedGroupCleanup(groupId: string): Promise<() => Promise<void>> {
    const memberUserIds = (await this.groupMembers.listUserIdsByGroupIds([groupId])).get(groupId) ?? [];
    return async () => {
      await this.deleteByPrincipals({ principalType: AlertPrincipalType.Group, principalIds: [groupId] });
      await this.pruneOutOfScope({ userIds: memberUserIds });
    };
  }

  // User Accounts has no transaction view, so ghost users are not left out here; a ghost is never offered as a
  // recipient.
  async filterInScope(
    scope: TRecipientResolveScope,
    recipients: TChannelRecipientInput[]
  ): Promise<TChannelRecipientInput[]> {
    const userIds = idsOfType(recipients, AlertPrincipalType.User);
    const groupIds = idsOfType(recipients, AlertPrincipalType.Group);
    const inScope =
      userIds.length || groupIds.length
        ? await this.membership.findPrincipalsInAlertScope({
            orgId: scope.orgId,
            projectId: scope.projectId ?? null,
            userIds,
            groupIds,
            checkGroupsInOrg: true
          })
        : NO_PRINCIPALS;
    return keepInScope(scope, recipients, inScope);
  }
}
