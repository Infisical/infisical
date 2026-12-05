import { AccessScope, ProjectMembershipRole } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import { TChannelRecipientRecord } from "../../models/channel-recipients";
import { AlertPrincipalType } from "../../models/enums";
import { TChannelRecipientInput } from "../alerts/service";
import {
  TAlertChannelStore,
  TAlertEmailDomainLookup,
  TAlertGroupMemberLookup,
  TAlertingStores,
  TAlertMembershipLookup,
  TAlertRecipient,
  TAlertUserDirectory
} from "../dependencies";
import { AlertRecipientTransaction } from "./alert-recipient-transaction";
import { idsOfType, keepInScope, NO_PRINCIPALS, reachScopesOf } from "./scope-checks";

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

const SWEEP_PAGE_SIZE = 500;

export class AlertRecipientService implements TAlertRecipientService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAlertingStores>,
    private readonly alertChannelStore: Pick<TAlertChannelStore, "listUserRecipients">,
    private readonly userService: TAlertUserDirectory,
    private readonly membershipService: TAlertMembershipLookup,
    private readonly groupMemberService: TAlertGroupMemberLookup,
    private readonly emailDomainService: TAlertEmailDomainLookup,
    private readonly now: () => Date = () => new Date()
  ) {}

  async resolveMany(
    recipientsByChannel: Map<string, TChannelRecipientRecord[]>,
    scope: TRecipientResolveScope
  ): Promise<Map<string, TAlertRecipient[]>> {
    const allRows = [...recipientsByChannel.values()].flat();
    const projectId = scope.projectId ?? null;
    const groupIds = idsOfType(allRows, AlertPrincipalType.Group);
    const namedUserIds = new Set(idsOfType(allRows, AlertPrincipalType.User));
    const wants = (principalType: AlertPrincipalType) =>
      Boolean(projectId) && allRows.some((r) => r.principalType === principalType && r.principalId === projectId);

    const verifiedDomains = allRows.some((r) => r.principalType === AlertPrincipalType.Email)
      ? new Set((await this.emailDomainService.listVerifiedDomains(scope.orgId)).map((domain) => domain.toLowerCase()))
      : new Set<string>();

    const groupMembers = groupIds.length
      ? await this.groupMemberService.listUserIdsByGroupIds(groupIds)
      : new Map<string, string[]>();
    groupMembers.forEach((members) => members.forEach((userId) => namedUserIds.add(userId)));

    const { memberIds, adminIds } = await this.projectWideCandidates(
      scope.orgId,
      projectId,
      wants(AlertPrincipalType.ProjectMembers),
      wants(AlertPrincipalType.ProjectAdmins)
    );

    // The scope lookups expect ghost users left out, and a user with no account reaches nothing.
    const candidateIds = [...new Set([...namedUserIds, ...memberIds, ...adminIds])];
    const usersById = new Map(
      (candidateIds.length ? await this.userService.listUsersByIds(candidateIds) : [])
        .filter((user) => !user.isGhost)
        .map((user) => [user.id, user])
    );
    const known = (ids: Iterable<string>) => [...ids].filter((id) => usersById.has(id));

    // Project-wide recipients skip findPrincipalsInAlertScope: its own-org-row check would drop everyone in a
    // sub-org, where people get in through a linked root group.
    const projectWideIds = known(new Set([...memberIds, ...adminIds]));
    const [inScope, withOrgAccess] = await Promise.all([
      this.membershipService.findPrincipalsInAlertScope({
        orgId: scope.orgId,
        projectId,
        userIds: known(namedUserIds),
        groupIds
      }),
      projectWideIds.length
        ? this.membershipService.findUsersWithAlertOrgAccess(
            scope.orgId,
            projectWideIds.map((userId) => {
              const user = usersById.get(userId)!;
              return { userId, isAccepted: user.isAccepted, isGhost: user.isGhost };
            })
          )
        : new Set<string>()
    ]);
    const projectMemberIds = memberIds.filter((userId) => withOrgAccess.has(userId));
    const projectAdminIds = adminIds.filter((userId) => withOrgAccess.has(userId));

    const result = new Map<string, TAlertRecipient[]>();
    recipientsByChannel.forEach((rows, channelId) => {
      const userIds = new Set<string>();
      const emails = new Set<string>();
      rows.forEach((recipient) => {
        switch (recipient.principalType) {
          case AlertPrincipalType.User:
            if (inScope.userIds.has(recipient.principalId)) userIds.add(recipient.principalId);
            break;
          case AlertPrincipalType.Group:
            if (inScope.groupIds.has(recipient.principalId)) {
              (groupMembers.get(recipient.principalId) ?? [])
                .filter((userId) => inScope.userIds.has(userId))
                .forEach((userId) => userIds.add(userId));
            }
            break;
          case AlertPrincipalType.ProjectMembers:
            if (projectId && recipient.principalId === projectId) {
              projectMemberIds.forEach((userId) => userIds.add(userId));
            }
            break;
          case AlertPrincipalType.ProjectAdmins:
            if (projectId && recipient.principalId === projectId) {
              projectAdminIds.forEach((userId) => userIds.add(userId));
            }
            break;
          case AlertPrincipalType.Email:
            emails.add(recipient.principalId.toLowerCase());
            break;
          default:
            logger.warn(`Unknown alert recipient principal type '${String(recipient.principalType)}'`);
        }
      });

      const resolved: TAlertRecipient[] = [];
      userIds.forEach((userId) => {
        const user = usersById.get(userId);
        if (user?.email) resolved.push({ userId: user.id, email: user.email, firstName: user.firstName });
      });
      const userEmails = new Set(resolved.map((recipient) => recipient.email.toLowerCase()));
      emails.forEach((email) => {
        if (!userEmails.has(email) && verifiedDomains.has(email.split("@")[1]?.toLowerCase() ?? "")) {
          resolved.push({ email });
        }
      });
      result.set(channelId, resolved);
    });
    return result;
  }

  async findOutOfScopeUserRecipients({
    limit,
    budgetMs
  }: {
    limit: number;
    budgetMs: number;
  }): Promise<{ orgId: string; userId: string }[]> {
    const deadline = this.now().getTime() + budgetMs;
    const found = new Map<string, { orgId: string; userId: string }>();
    let after: { channelId: string; userId: string } | undefined;

    while (found.size < limit && this.now().getTime() < deadline) {
      // eslint-disable-next-line no-await-in-loop -- pages follow a cursor
      const page = await this.alertChannelStore.listUserRecipients({ after, limit: SWEEP_PAGE_SIZE });
      if (!page.length) break;

      const { scopes, stillReaches } = reachScopesOf(page);
      // eslint-disable-next-line no-await-in-loop -- pages follow a cursor
      const reach = await this.membershipService.findPrincipalsStillReaching({ scopes });
      for (const row of page) {
        if (found.size >= limit) break;
        if (!stillReaches(reach, row)) {
          found.set(`${row.orgId}:${row.principalId}`, { orgId: row.orgId, userId: row.principalId });
        }
      }

      if (page.length < SWEEP_PAGE_SIZE) break;
      const last = page[page.length - 1];
      after = { channelId: last.channelId, userId: last.principalId };
    }
    return [...found.values()];
  }

  async filterInScope(
    scope: TRecipientResolveScope,
    recipients: TChannelRecipientInput[]
  ): Promise<TChannelRecipientInput[]> {
    const groupIds = idsOfType(recipients, AlertPrincipalType.Group);
    const requestedUserIds = idsOfType(recipients, AlertPrincipalType.User);
    if (!requestedUserIds.length && !groupIds.length) return keepInScope(scope, recipients, NO_PRINCIPALS);

    const userIds = requestedUserIds.length
      ? (await this.userService.listUsersByIds(requestedUserIds, { readFrom: ReadFrom.Primary }))
          .filter((user) => !user.isGhost)
          .map((user) => user.id)
      : [];
    const inScope = await this.membershipService.findPrincipalsInAlertScope(
      { orgId: scope.orgId, projectId: scope.projectId ?? null, userIds, groupIds, checkGroupsInOrg: true },
      { readFrom: ReadFrom.Primary }
    );
    return keepInScope(scope, recipients, inScope);
  }

  within(tx: TTransaction): TAlertRecipientTransaction {
    return new AlertRecipientTransaction(
      this.transactionRunner.within(tx),
      this.membershipService.within(tx),
      this.groupMemberService.within(tx)
    );
  }

  // Direct and group members of the project, and its direct admins (an admin only through a group is left out on
  // purpose), before the org access check. A membership with no role assignment counts for neither.
  private async projectWideCandidates(
    orgId: string,
    projectId: string | null,
    wantsMembers: boolean,
    wantsAdmins: boolean
  ): Promise<{ memberIds: string[]; adminIds: string[] }> {
    if (!projectId || (!wantsMembers && !wantsAdmins)) return { memberIds: [], adminIds: [] };
    const projectScope = { scope: AccessScope.Project as const, orgId, projectId };
    const now = this.now();

    const [direct, groups] = await Promise.all([
      this.membershipService.listMembers(projectScope, { actorType: ActorType.USER }),
      wantsMembers ? this.membershipService.listMembers(projectScope, { actorType: "group" }) : []
    ]);
    const withRoles = direct.filter((membership) => membership.roles.length > 0);
    const adminIds = wantsAdmins
      ? withRoles
          .filter((membership) =>
            membership.roles.some((role) => role.role === ProjectMembershipRole.Admin && role.isActive(now))
          )
          .map((membership) => membership.actor.id)
      : [];
    if (!wantsMembers) return { memberIds: [], adminIds: [...new Set(adminIds)] };

    const projectGroupIds = groups.filter((membership) => membership.roles.length > 0).map((m) => m.actor.id);
    const viaGroups = projectGroupIds.length
      ? await this.groupMemberService.listUserIdsByGroupIds(projectGroupIds)
      : new Map<string, string[]>();
    const memberIds = new Set(withRoles.map((membership) => membership.actor.id));
    viaGroups.forEach((members) => members.forEach((userId) => memberIds.add(userId)));
    return { memberIds: [...memberIds], adminIds: [...new Set(adminIds)] };
  }
}
