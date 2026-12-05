import { Knex } from "knex";

import { OrgMembershipStatus, ProjectMembershipRole } from "@app/db/schemas";
import { TemporaryAccess } from "@app/domains/platform/access-control/ce/module";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectMembershipDALFactory } from "@app/services/project-membership/project-membership-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

export type TOrgAccessDALs = {
  orgDAL: Pick<TOrgDALFactory, "findMembership" | "findActorsWithActiveOrgAccess">;
  userDAL: Pick<TUserDALFactory, "find">;
};

// Users with a way into the org: an active, accepted membership of their own, or, without one, an accepted account
// in a group linked into the org. The second is how everyone reaches a sub-org. Losing that path leaves project
// memberships behind until the org access reconcile removes them, so the project's member listings alone can't be
// trusted for it.
export const findUsersWithOrgAccess = async (
  { orgDAL, userDAL }: TOrgAccessDALs,
  { orgId, userIds }: { orgId: string; userIds: string[] },
  tx?: Knex
): Promise<Set<string>> => {
  const withAccess = new Set<string>();
  if (userIds.length === 0) return withAccess;

  const withOwnMembership = new Set<string>();
  (await orgDAL.findMembership({ $in: { actorUserId: userIds }, scopeOrgId: orgId }, { tx })).forEach((membership) => {
    if (!membership.actorUserId) return;
    withOwnMembership.add(membership.actorUserId);
    if (membership.isActive && membership.status === OrgMembershipStatus.Accepted) {
      withAccess.add(membership.actorUserId);
    }
  });

  const throughGroupOnly = userIds.filter((userId) => !withOwnMembership.has(userId));
  if (throughGroupOnly.length === 0) return withAccess;

  // A group row's isPending isn't cleared when its user finishes signup, so the account itself is checked instead.
  const acceptedUserIds = (await userDAL.find({ $in: { id: throughGroupOnly } }, { tx }))
    .filter((user) => user.isAccepted)
    .map((user) => user.id);
  if (acceptedUserIds.length === 0) return withAccess;

  const { userIds: viaGroup } = await orgDAL.findActorsWithActiveOrgAccess(
    { orgId, userIds: acceptedUserIds, identityIds: [] },
    tx
  );
  viaGroup.forEach((userId) => withAccess.add(userId));
  return withAccess;
};

// Direct project members only: admins through a group are left out on purpose.
export const findProjectAdminUserIds = async (
  deps: TOrgAccessDALs & {
    projectMembershipDAL: Pick<TProjectMembershipDALFactory, "findAllProjectMembers">;
  },
  { orgId, projectId }: { orgId: string; projectId: string }
): Promise<Set<string>> => {
  const admins = (await deps.projectMembershipDAL.findAllProjectMembers(projectId)).filter((member) =>
    member.roles.some((role) => role.role === ProjectMembershipRole.Admin && TemporaryAccess.restore(role).isActive())
  );
  return findUsersWithOrgAccess(deps, { orgId, userIds: [...new Set(admins.map((member) => member.user.id))] });
};
