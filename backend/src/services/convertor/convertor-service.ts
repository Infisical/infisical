import { AccessScope } from "@app/db/schemas";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { NotFoundError } from "@app/lib/errors";

import { TMembershipDALFactory } from "../membership/membership-dal";
import { TProjectDALFactory } from "../project/project-dal";

type TConvertorServiceFactoryDep = {
  projectDAL: Pick<TProjectDALFactory, "findOne">;
  membershipDAL: Pick<TMembershipDALFactory, "findOne">;
  groupDAL: Pick<TGroupDALFactory, "findOneByNameAndOrgScope">;
};

export type TConvertorServiceFactory = ReturnType<typeof convertorServiceFactory>;

export const convertorServiceFactory = ({ projectDAL, membershipDAL, groupDAL }: TConvertorServiceFactoryDep) => {
  const projectSlugToId = async (dto: { slug: string; orgId: string }) => {
    const project = await projectDAL.findOne({
      orgId: dto.orgId,
      slug: dto.slug
    });
    if (!project) throw new NotFoundError({ message: `Project with slug ${dto.slug} not found` });
    return project;
  };

  const userMembershipIdToUserId = async (membershipId: string, scope: AccessScope, orgId: string) => {
    const membership = await membershipDAL.findOne({
      scope,
      id: membershipId,
      scopeOrgId: orgId
    });
    if (!membership || !membership.actorUserId) {
      throw new NotFoundError({ message: `Membership with id ${membershipId} not found` });
    }
    return { userId: membership.actorUserId, membership };
  };

  const groupMembershipIdToGroupId = async (membershipId: string, scope: AccessScope, orgId: string) => {
    const membership = await membershipDAL.findOne({
      scope,
      id: membershipId,
      scopeOrgId: orgId
    });
    if (!membership || !membership.actorGroupId) {
      throw new NotFoundError({ message: `Membership with id ${membershipId} not found` });
    }

    return { groupId: membership.actorGroupId, membership };
  };

  const identityMembershipIdToIdentityId = async (membershipId: string, scope: AccessScope, orgId: string) => {
    const membership = await membershipDAL.findOne({
      scope,
      id: membershipId,
      scopeOrgId: orgId
    });
    if (!membership || !membership.actorIdentityId) {
      throw new NotFoundError({ message: `Membership with id ${membershipId} not found` });
    }

    return { identityId: membership.actorIdentityId, membership };
  };

  const identityIdToMembershipId = async (identityId: string, scope: AccessScope, scopeId: string) => {
    let fieldName = "scopeOrgId";
    if (scope === AccessScope.Project) {
      fieldName = "scopeProjectId";
    }

    const membership = await membershipDAL.findOne({
      scope,
      actorIdentityId: identityId,
      [fieldName]: scopeId
    });

    if (!membership) {
      throw new NotFoundError({ message: `Identity with id ${identityId} not found` });
    }

    return { membershipId: membership.id, membership };
  };

  const getGroupIdFromName = async (name: string, orgId: string) => {
    const group = await groupDAL.findOneByNameAndOrgScope(name, orgId);
    if (!group) throw new NotFoundError({ message: `Failed to find group with name ${name}` });
    return { groupId: group.id, group };
  };

  return {
    projectSlugToId,
    userMembershipIdToUserId,
    groupMembershipIdToGroupId,
    identityMembershipIdToIdentityId,
    identityIdToMembershipId,
    getGroupIdFromName
  };
};
