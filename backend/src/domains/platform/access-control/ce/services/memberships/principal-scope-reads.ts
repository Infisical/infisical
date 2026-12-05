import { OrgMembershipStatus } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";

import { TGrantStore, TMembershipStore, TOwnOrgMembershipState, TPrincipalIds } from "../dependencies";

export type TAlertScopeInput = {
  orgId: string;
  projectId: string | null;
  userIds: string[];
  groupIds: string[];
  // At the org scope only: keep just the org's own groups. Off, the group ids come back unchanged.
  checkGroupsInOrg?: boolean;
};

// What User Accounts knows about a user, which Access Control doesn't store.
export type TUserAccountState = { userId: string; isAccepted: boolean; isGhost: boolean };

type TScopeReadStores = { membershipStore: TMembershipStore; grantStore: TGrantStore };

const isActiveAndAccepted = ({ isActive, status }: TOwnOrgMembershipState) =>
  isActive && status === OrgMembershipStatus.Accepted;

const activeAcceptedUserIds = (memberships: Map<string, TOwnOrgMembershipState>) =>
  [...memberships].filter(([, membership]) => isActiveAndAccepted(membership)).map(([userId]) => userId);

// A deactivated or invited user keeps their memberships, so the project rows alone would still match them: users need
// their own active, accepted org row first, at every scope. Callers leave out ghost users.
export const findPrincipalsInAlertScope = async (
  { membershipStore, grantStore }: TScopeReadStores,
  { orgId, projectId, userIds, groupIds, checkGroupsInOrg = false }: TAlertScopeInput,
  options?: TReadOptions
): Promise<TPrincipalIds> => {
  if (!userIds.length && !groupIds.length) return { userIds: new Set(), groupIds: new Set() };

  const activeUserIds = userIds.length
    ? activeAcceptedUserIds(await membershipStore.findOwnUserOrgMemberships({ orgId, userIds }, options))
    : [];

  if (projectId) {
    return membershipStore.findProjectSubjectsReaching({ orgId, projectId, userIds: activeUserIds, groupIds }, options);
  }

  if (!checkGroupsInOrg || !groupIds.length) return { userIds: new Set(activeUserIds), groupIds: new Set(groupIds) };

  const groups = await grantStore.findGroupsByIds(groupIds, options);
  return {
    userIds: new Set(activeUserIds),
    groupIds: new Set(groups.filter((group) => group.orgId === orgId).map((group) => group.id))
  };
};

// Without a row of their own, users reach a sub-org through a group linked into it. A group row's isPending isn't
// cleared when its user finishes signup, so that path checks the account instead. Legacy never saw a ghost's own row
// (its query joined non-ghost users), so a ghost is judged by the group path alone.
export const findUsersWithAlertOrgAccess = async (
  { membershipStore }: Pick<TScopeReadStores, "membershipStore">,
  { orgId, accounts }: { orgId: string; accounts: TUserAccountState[] },
  options?: TReadOptions
): Promise<Set<string>> => {
  if (!accounts.length) return new Set();

  const own = await membershipStore.findOwnUserOrgMemberships(
    { orgId, userIds: accounts.filter((account) => !account.isGhost).map((account) => account.userId) },
    options
  );
  const withAccess = new Set(activeAcceptedUserIds(own));

  const acceptedThroughGroupOnly = accounts
    .filter((account) => !own.has(account.userId) && account.isAccepted)
    .map((account) => account.userId);
  if (!acceptedThroughGroupOnly.length) return withAccess;

  const { userIds: viaGroup } = await membershipStore.findActorsWithActiveOrgAccess(
    { orgId, userIds: acceptedThroughGroupOnly, identityIds: [] },
    options
  );
  viaGroup.forEach((userId) => withAccess.add(userId));
  return withAccess;
};
