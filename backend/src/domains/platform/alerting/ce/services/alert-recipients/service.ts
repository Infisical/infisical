import { AccessScope, ProjectMembershipRole } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import type { TGroupMemberService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import { TChannelRecipientRecord } from "../../models/channel-recipients";
import { AlertPrincipalType } from "../../models/enums";
import { TChannelRecipientInput } from "../alert-channels/service";
import {
  TAlertApprovers,
  TAlertChannelStore,
  TAlertEmailDomainLookup,
  TAlertingStores,
  TAlertRecipient,
  TAlertRecipientSweepCursorCache
} from "../dependencies";
import { isLiveProject } from "../helpers/pending-deletion";
import {
  AlertRecipientTransaction,
  TAlertRecipientTransaction,
  TRecipientResolveScope
} from "./alert-recipient-transaction";
import { idsOfType, keepInScope, NO_PRINCIPALS, reachScopesOf } from "./scope-checks";

// Who a channel's recipients are at send time.
export type TAlertRecipientService = {
  // Each channel's recipients resolved to addresses, out-of-scope principals and unverified email domains dropped.
  resolveMany(
    recipientsByChannel: Map<string, TChannelRecipientRecord[]>,
    scope: TRecipientResolveScope & { approvers?: TAlertApprovers }
  ): Promise<Map<string, TAlertRecipient[]>>;
  // User recipients pruneOutOfScope would drop, with the channel's org, for the sweep to hand back to it. Pages
  // through the recipient rows from the replica, stopping at `limit` results or when `budgetMs` runs out. The next call
  // starts where this one stopped only once `advance` is called, so a caller that failed to prune them finds them again.
  findOutOfScopeUserRecipients(input: {
    limit: number;
    budgetMs: number;
  }): Promise<{ recipients: { orgId: string; userId: string }[]; advance: () => Promise<void> }>;
  // For recipient lists carried in from outside Alerting, which can name someone who has since left the scope: an
  // out-of-scope user, group or project id is dropped rather than failing the write.
  filterInScope(scope: TRecipientResolveScope, recipients: TChannelRecipientInput[]): Promise<TChannelRecipientInput[]>;
  within(tx: TTransaction): TAlertRecipientTransaction;
};

const SWEEP_PAGE_SIZE = 500;

const NO_APPROVERS: TAlertApprovers = { userIds: [], groupIds: [] };

// Who receives an alert is decided at send time from the primary, so a lagging replica never sends one to someone who
// just lost access.
const PRIMARY = { readFrom: ReadFrom.Primary };

export class AlertRecipientService implements TAlertRecipientService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAlertingStores>,
    private readonly alertChannelStore: Pick<TAlertChannelStore, "listUserRecipients">,
    private readonly userService: TUserService,
    private readonly membershipService: TMembershipService,
    private readonly groupMemberService: TGroupMemberService,
    private readonly emailDomainService: TAlertEmailDomainLookup,
    private readonly projectsService: TProjectsService,
    private readonly alertRecipientSweepCursorCache: TAlertRecipientSweepCursorCache,
    private readonly now: () => Date = () => new Date()
  ) {}

  async resolveMany(
    recipientsByChannel: Map<string, TChannelRecipientRecord[]>,
    scope: TRecipientResolveScope & { approvers?: TAlertApprovers }
  ): Promise<Map<string, TAlertRecipient[]>> {
    const allRows = [...recipientsByChannel.values()].flat();
    const projectId = scope.projectId ?? null;
    const groupIds = idsOfType(allRows, AlertPrincipalType.Group);
    const namedUserIds = new Set(idsOfType(allRows, AlertPrincipalType.User));
    const wants = (principalType: AlertPrincipalType) =>
      Boolean(projectId) && allRows.some((r) => r.principalType === principalType && r.principalId === projectId);
    const wantsApprovers = wants(AlertPrincipalType.Approvers);

    const verifiedDomains = allRows.some((r) => r.principalType === AlertPrincipalType.Email)
      ? new Set(
          (await this.emailDomainService.listVerifiedDomains(scope.orgId, PRIMARY)).map((domain) =>
            domain.toLowerCase()
          )
        )
      : new Set<string>();

    const groupMembers = groupIds.length
      ? await this.groupMemberService.listUserIdsByGroupIds(groupIds, PRIMARY)
      : new Map<string, string[]>();
    groupMembers.forEach((members) => members.forEach((userId) => namedUserIds.add(userId)));

    const { memberIds, adminIds } = await this.projectWideCandidates(
      scope.orgId,
      projectId,
      wants(AlertPrincipalType.ProjectMembers) || wantsApprovers,
      wants(AlertPrincipalType.ProjectAdmins)
    );
    const approverIds = wantsApprovers ? await this.approversInProject(scope.approvers ?? NO_APPROVERS, memberIds) : [];

    // The scope lookups expect ghost users left out, and a user with no account reaches nothing.
    const candidateIds = [...new Set([...namedUserIds, ...memberIds, ...adminIds])];
    const usersById = new Map(
      (candidateIds.length ? await this.userService.listUsersByIds(candidateIds, PRIMARY) : [])
        .filter((user) => !user.isGhost)
        .map((user) => [user.id, user])
    );
    const known = (ids: Iterable<string>) => [...ids].filter((id) => usersById.has(id));

    // Project-wide recipients skip findPrincipalsInScopes: its own-org-row check would drop everyone in a sub-org,
    // where people get in through a linked root group.
    const projectWideIds = known(new Set([...memberIds, ...adminIds]));
    const [inScope, withOrgAccess] = await Promise.all([
      this.findNamedInScope(scope.orgId, projectId, known(namedUserIds), groupIds),
      projectWideIds.length
        ? this.membershipService.findUsersWithAcceptedOrgAccess(
            scope.orgId,
            projectWideIds.map((userId) => ({ userId, isAccepted: usersById.get(userId)!.isAccepted })),
            PRIMARY
          )
        : new Set<string>()
    ]);
    const projectMemberIds = memberIds.filter((userId) => withOrgAccess.has(userId));
    const projectAdminIds = adminIds.filter((userId) => withOrgAccess.has(userId));
    const approverRecipientIds = approverIds.filter((userId) => withOrgAccess.has(userId));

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
          case AlertPrincipalType.Approvers:
            if (projectId && recipient.principalId === projectId) {
              approverRecipientIds.forEach((userId) => userIds.add(userId));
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
  }): Promise<{ recipients: { orgId: string; userId: string }[]; advance: () => Promise<void> }> {
    const deadline = this.now().getTime() + budgetMs;
    const found = new Map<string, { orgId: string; userId: string }>();
    // Carries on where the last run stopped, so rows that use up the budget at the start of the table never keep the
    // sweep from reaching later ones. Reaching the end starts the next run from the beginning.
    let after = await this.alertRecipientSweepCursorCache.load();

    while (found.size < limit && this.now().getTime() < deadline) {
      // eslint-disable-next-line no-await-in-loop -- pages follow a cursor
      const page = await this.alertChannelStore.listUserRecipients({ after, limit: SWEEP_PAGE_SIZE });
      if (!page.length) {
        after = undefined;
        break;
      }

      const { scopes, stillReaches } = reachScopesOf(page);
      // eslint-disable-next-line no-await-in-loop -- pages follow a cursor
      const reach = await this.membershipService.findPrincipalsInScopes({ scopes });
      let checked = page[page.length - 1];
      for (const row of page) {
        if (!stillReaches(reach, row)) {
          found.set(`${row.orgId}:${row.principalId}`, { orgId: row.orgId, userId: row.principalId });
        }
        if (found.size >= limit) {
          checked = row;
          break;
        }
      }

      if (page.length < SWEEP_PAGE_SIZE && checked === page[page.length - 1]) {
        after = undefined;
        break;
      }
      after = { channelId: checked.channelId, userId: checked.principalId };
    }
    const next = after;
    return { recipients: [...found.values()], advance: () => this.alertRecipientSweepCursorCache.save(next) };
  }

  async filterInScope(
    scope: TRecipientResolveScope,
    recipients: TChannelRecipientInput[]
  ): Promise<TChannelRecipientInput[]> {
    const groupIds = idsOfType(recipients, AlertPrincipalType.Group);
    const requestedUserIds = idsOfType(recipients, AlertPrincipalType.User);
    if (!requestedUserIds.length && !groupIds.length) return keepInScope(scope, recipients, NO_PRINCIPALS);

    const projectId = scope.projectId ?? null;
    if (projectId && !(await isLiveProject(this.projectsService, projectId, ReadFrom.Primary))) {
      return keepInScope(scope, recipients, NO_PRINCIPALS);
    }

    const userIds = requestedUserIds.length
      ? (await this.userService.listUsersByIds(requestedUserIds, { readFrom: ReadFrom.Primary }))
          .filter((user) => !user.isGhost)
          .map((user) => user.id)
      : [];
    const [inScope] = await this.membershipService.findPrincipalsInScopes(
      { scopes: [{ orgId: scope.orgId, projectId, userIds, groupIds }] },
      { readFrom: ReadFrom.Primary }
    );
    return keepInScope(scope, recipients, inScope);
  }

  // A project awaiting deletion has no named recipients, as validation refuses them; the membership read ignores
  // deletion so that cleanup keeps them for a restore.
  private async findNamedInScope(
    orgId: string,
    projectId: string | null,
    userIds: string[],
    groupIds: string[]
  ): Promise<{ userIds: Set<string>; groupIds: Set<string> }> {
    if (projectId && !(await isLiveProject(this.projectsService, projectId, ReadFrom.Primary))) return NO_PRINCIPALS;
    const [inScope] = await this.membershipService.findPrincipalsInScopes(
      { scopes: [{ orgId, projectId, userIds, groupIds }] },
      PRIMARY
    );
    return inScope;
  }

  within(tx: TTransaction): TAlertRecipientTransaction {
    return new AlertRecipientTransaction(
      this.transactionRunner.within(tx),
      this.membershipService.within(tx),
      this.groupMemberService.within(tx)
    );
  }

  // Approvers come from the request rather than a name someone saved, so like project members they skip the named
  // check, whose own-org-row rule would drop sub-org approvers who can still approve. Those still in the project count.
  private async approversInProject(approvers: TAlertApprovers, memberIds: string[]): Promise<string[]> {
    const viaGroups = approvers.groupIds.length
      ? await this.groupMemberService.listUserIdsByGroupIds(approvers.groupIds, PRIMARY)
      : new Map<string, string[]>();
    const members = new Set(memberIds);
    return [...new Set([...approvers.userIds, ...[...viaGroups.values()].flat()])].filter((userId) =>
      members.has(userId)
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
      this.membershipService.listMembers(projectScope, { actorType: ActorType.USER }, PRIMARY),
      wantsMembers ? this.membershipService.listMembers(projectScope, { actorType: "group" }, PRIMARY) : []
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
      ? await this.groupMemberService.listUserIdsByGroupIds(projectGroupIds, PRIMARY)
      : new Map<string, string[]>();
    const memberIds = new Set(withRoles.map((membership) => membership.actor.id));
    viaGroups.forEach((members) => members.forEach((userId) => memberIds.add(userId)));
    return { memberIds: [...memberIds], adminIds: [...new Set(adminIds)] };
  }
}
