import type { Knex } from "knex";

import { AccessScope, RESOURCE_SCOPE, ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  PkiResourcePermissionService,
  TPkiManagedResourceType,
  TPkiResourcePermissionService,
  TPkiResourceRole
} from "@app/domains/certificates/cert-manager/ce/module";
import { Actor, type TActorKind, type TPrincipalActor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  Membership,
  TActorGrantsService,
  TMembershipService,
  TRetainRole,
  TRoleInput
} from "@app/domains/platform/access-control/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { TCertificatePolicyDALFactory } from "@app/services/certificate-policy/certificate-policy-dal";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import {
  PKI_RESOURCE_LABELS,
  PkiResourceMemberKind,
  TGrantCreatorFullAccessDTO,
  TGrantPkiResourceAccessDTO,
  TListPkiResourceAccessDTO,
  TPkiResourceAccessGrant,
  TPkiResourceAccessSummary,
  TRevokePkiResourceAccessDTO,
  TUpdatePkiResourceAccessDTO
} from "./pki-resource-access-types";

type TPkiResourceAccessServiceFactoryDep = {
  membershipService: TMembershipService;
  actorGrantsService: Pick<TActorGrantsService, "getActorGrants">;
  pkiResourcePermissionService: TPkiResourcePermissionService;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById"> & { primaryNode?: () => Knex };
  certificatePolicyDAL: Pick<TCertificatePolicyDALFactory, "findById"> & { primaryNode?: () => Knex };
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findById"> & { primaryNode?: () => Knex };
  userDAL: Pick<TUserDALFactory, "find">;
  machineIdentityService: Pick<TIdentityService, "findByIds">;
  groupDAL: Pick<TGroupDALFactory, "find">;
};

export interface TPkiResourceAccessService {
  listMyRoles(dto: {
    actor: TListPkiResourceAccessDTO["actor"];
    projectId: string;
    resourceType: TPkiManagedResourceType;
  }): Promise<{ isProjectAdmin: boolean; rolesByResourceId: Record<string, "admin" | "operator"> }>;
  listAccess(dto: TListPkiResourceAccessDTO): Promise<TPkiResourceAccessSummary>;
  grantAccess(
    dto: TGrantPkiResourceAccessDTO
  ): Promise<{ grant: TPkiResourceAccessGrant; resourceName: string; actorLabel: string }>;
  updateAccess(
    dto: TUpdatePkiResourceAccessDTO
  ): Promise<{ grant: TPkiResourceAccessGrant; resourceName: string; actorLabel: string }>;
  revokeAccess(dto: TRevokePkiResourceAccessDTO): Promise<{
    membershipId: string;
    resourceName: string;
    actorType: PkiResourceMemberKind;
    actorId: string;
    actorLabel: string;
  }>;
  grantCreatorFullAccess(dto: TGrantCreatorFullAccessDTO, tx: Knex): Promise<void>;
  grantActorsFullAccess(
    input: {
      orgId: string;
      rootOrgId?: string;
      projectId: string;
      resourceType: TPkiManagedResourceType;
      resourceId: string;
      userIds?: string[];
      identityIds?: string[];
      groupIds?: string[];
    },
    tx: Knex
  ): Promise<void>;
  deleteAllResourceGrants(
    input: { orgId: string; projectId: string; resourceType: TPkiManagedResourceType; resourceId: string },
    tx: Knex
  ): Promise<void>;
}

const BUILTIN_PKI_RESOURCE_ROLES: readonly string[] = [ResourceMembershipRole.Operator, ResourceMembershipRole.Admin];

const LAST_ADMIN_REFUSAL = (resourceType: TPkiManagedResourceType) =>
  `At least one Admin must remain on this ${PKI_RESOURCE_LABELS[resourceType].singular}.`;

const buildRetainAdmin = ({
  projectId,
  resourceType,
  resourceId
}: {
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
}): TRetainRole => ({
  role: ResourceMembershipRole.Admin,
  scope: { scope: "resource", projectId, resourceType, resourceId },
  holders: { usersOnly: false, countsUnexpiredTemporary: false },
  enforced: "when-losing-a-holder",
  refusal: LAST_ADMIN_REFUSAL(resourceType)
});

const toActor = (actorType: PkiResourceMemberKind, actorId: string): Actor => {
  if (actorType === PkiResourceMemberKind.User) return Actor.user(actorId);
  if (actorType === PkiResourceMemberKind.Identity) return Actor.identity(actorId);
  return Actor.group(actorId);
};

const toMemberKind = (actorType: TActorKind): PkiResourceMemberKind => {
  if (actorType === ActorType.USER) return PkiResourceMemberKind.User;
  if (actorType === ActorType.IDENTITY) return PkiResourceMemberKind.Identity;
  return PkiResourceMemberKind.Group;
};

const formatActorLabel = (grant: TPkiResourceAccessGrant): string => {
  if (!grant.details) return grant.actorId;
  if ("email" in grant.details) {
    return grant.details.name || grant.details.email || grant.details.username || grant.actorId;
  }
  return grant.details.name || grant.actorId;
};

export const pkiResourceAccessServiceFactory = ({
  membershipService,
  actorGrantsService,
  pkiResourcePermissionService,
  certificateAuthorityDAL,
  certificatePolicyDAL,
  certificateProfileDAL,
  userDAL,
  machineIdentityService,
  groupDAL
}: TPkiResourceAccessServiceFactoryDep): TPkiResourceAccessService => {
  const $assertResourceExistsInProject = async ({
    resourceType,
    resourceId,
    projectId
  }: {
    resourceType: TPkiManagedResourceType;
    resourceId: string;
    projectId: string;
  }) => {
    const label = PKI_RESOURCE_LABELS[resourceType].singular;
    if (resourceType === ResourceType.CertificateAuthority) {
      const ca = await certificateAuthorityDAL.findById(resourceId, certificateAuthorityDAL.primaryNode?.());
      if (!ca || ca.projectId !== projectId) {
        throw new NotFoundError({ message: `Certificate authority with ID '${resourceId}' not found.` });
      }
      return { id: ca.id, name: ca.name };
    }
    if (resourceType === ResourceType.CertificatePolicy) {
      const policy = await certificatePolicyDAL.findById(resourceId, certificatePolicyDAL.primaryNode?.());
      if (!policy || policy.projectId !== projectId) {
        throw new NotFoundError({ message: `Certificate policy with ID '${resourceId}' not found.` });
      }
      return { id: policy.id, name: policy.name };
    }
    const profile = await certificateProfileDAL.findById(resourceId, certificateProfileDAL.primaryNode?.());
    if (!profile || profile.projectId !== projectId) {
      throw new NotFoundError({ message: `${label} with ID '${resourceId}' not found.` });
    }
    return { id: profile.id, name: profile.slug };
  };

  const $buildDetailsMap = async (memberships: Membership[]) => {
    const userIds = [...new Set(memberships.filter((m) => m.actor.type === ActorType.USER).map((m) => m.actor.id))];
    const identityIds = [
      ...new Set(memberships.filter((m) => m.actor.type === ActorType.IDENTITY).map((m) => m.actor.id))
    ];
    const groupIds = [...new Set(memberships.filter((m) => m.actor.type === "group").map((m) => m.actor.id))];

    const [users, identities, groups] = await Promise.all([
      userIds.length ? userDAL.find({ $in: { id: userIds } }) : Promise.resolve([]),
      identityIds.length
        ? machineIdentityService.findByIds(identityIds).then((found) => found.map((i) => i.toJSON()))
        : Promise.resolve([]),
      groupIds.length ? groupDAL.find({ $in: { id: groupIds } }) : Promise.resolve([])
    ]);

    const userMap = new Map(
      users.map((u) => {
        const fullName = [u.firstName, u.lastName].filter((p): p is string => Boolean(p?.trim())).join(" ") || null;
        return [u.id, { name: fullName, email: u.email ?? null, username: u.username ?? null }];
      })
    );
    const identityMap = new Map(identities.map((i) => [i.id, { name: i.name, authMethod: i.authMethod ?? null }]));
    const groupMap = new Map(groups.map((g) => [g.id, { name: g.name, slug: g.slug }]));
    return { userMap, identityMap, groupMap };
  };

  const $toGrant = (
    membership: Membership,
    details: {
      userMap: Map<string, { name: string | null; email: string | null; username: string | null }>;
      identityMap: Map<string, { name: string; authMethod: string | null }>;
      groupMap: Map<string, { name: string; slug: string }>;
    },
    now: Date
  ): TPkiResourceAccessGrant | null => {
    if (!membership.isActive) return null;
    const activeRole = membership
      .activeRoles(now)
      .find(
        (r) =>
          !r.customRoleId && (r.role === ResourceMembershipRole.Admin || r.role === ResourceMembershipRole.Operator)
      );
    if (!activeRole) return null;
    const actorType = toMemberKind(membership.actor.type);
    let memberDetails: TPkiResourceAccessGrant["details"] = null;
    if (actorType === PkiResourceMemberKind.User) {
      memberDetails = details.userMap.get(membership.actor.id) ?? null;
    } else if (actorType === PkiResourceMemberKind.Identity) {
      memberDetails = details.identityMap.get(membership.actor.id) ?? null;
    } else {
      memberDetails = details.groupMap.get(membership.actor.id) ?? null;
    }
    return {
      id: membership.id,
      actorType,
      actorId: membership.actor.id,
      role: activeRole.role as TPkiResourceRole,
      details: memberDetails,
      createdAt: membership.createdAt,
      updatedAt: membership.updatedAt
    };
  };

  const listMyRoles: TPkiResourceAccessService["listMyRoles"] = ({ actor, projectId, resourceType }) =>
    pkiResourcePermissionService.getMyResourceRoles({ actor, projectId, resourceType });

  const listAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId
  }: TListPkiResourceAccessDTO): Promise<TPkiResourceAccessSummary> => {
    const normalizedResourceId = resourceId.toLowerCase();
    await $assertResourceExistsInProject({ resourceType, resourceId: normalizedResourceId, projectId });

    // Assert Read on primary before loading the access roster (blocks delegated OAuth tokens that get none()).
    const permission = await pkiResourcePermissionService.getResourcePermission(
      { actor, projectId, resourceType, resourceId: normalizedResourceId },
      { readFrom: ReadFrom.Primary }
    );
    permission.assert({
      action: PkiResourcePermissionActions.Read,
      subject: PKI_RESOURCE_PERMISSION_SUB[resourceType]
    });

    const callerCapabilities = PkiResourcePermissionService.capabilitiesFromPermission(resourceType, permission);

    const memberships = await membershipService.listMembers(
      {
        scope: RESOURCE_SCOPE,
        orgId: actor.org.id,
        projectId,
        resourceType,
        resourceId: normalizedResourceId
      },
      undefined,
      { readFrom: ReadFrom.Primary }
    );

    const now = new Date();
    const details = await $buildDetailsMap(memberships);
    const grants: TPkiResourceAccessGrant[] = [];
    for (const m of memberships) {
      const grant = $toGrant(m, details, now);
      if (grant) grants.push(grant);
    }

    const adminCount = grants.filter((g) => g.role === ResourceMembershipRole.Admin).length;

    return {
      adminCount,
      callerCapabilities,
      grants
    };
  };

  const grantAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId,
    actorType,
    actorId,
    role
  }: TGrantPkiResourceAccessDTO) => {
    const normalizedResourceId = resourceId.toLowerCase();
    const resource = await $assertResourceExistsInProject({
      resourceType,
      resourceId: normalizedResourceId,
      projectId
    });

    const permission = await pkiResourcePermissionService.getResourcePermission(
      { actor, projectId, resourceType, resourceId: normalizedResourceId },
      { readFrom: ReadFrom.Primary }
    );
    permission.assert({
      action: PkiResourcePermissionActions.ManageAccess,
      subject: PKI_RESOURCE_PERMISSION_SUB[resourceType]
    });

    const roleInput: TRoleInput = { role, isTemporary: false };
    const targetActor = toActor(actorType, actorId);
    const scope = {
      scope: RESOURCE_SCOPE,
      orgId: actor.org.id,
      projectId,
      resourceType,
      resourceId: normalizedResourceId
    } as const;

    // Verify target is an active member of both this organization and the Certificate Manager product
    // (matching Applications so recipients are never left locked out of GET/web paths).
    if (actorType === PkiResourceMemberKind.Group) {
      const groupOrgMembership = await membershipService.getMember(
        { scope: AccessScope.Organization, orgId: actor.org.id },
        Actor.group(actorId),
        { readFrom: ReadFrom.Primary }
      );
      if (!groupOrgMembership?.isActive) {
        throw new BadRequestError({
          message: "The target group does not belong to this organization, so access was not granted."
        });
      }
      const groupProjectMembership = await membershipService.getMember(
        { scope: AccessScope.Project, orgId: actor.org.id, projectId },
        Actor.group(actorId),
        { readFrom: ReadFrom.Primary }
      );
      if (!groupProjectMembership?.isActive) {
        throw new BadRequestError({
          message: `This group can't be added here yet. Ask a Product Admin to add them to Certificate Manager under Access Control first, then assign them to this ${PKI_RESOURCE_LABELS[resourceType].singular}.`
        });
      }
    } else {
      const principalActor = targetActor as TPrincipalActor;
      const orgAccess = await membershipService.findEffectiveOrgMembership(
        {
          actor: principalActor,
          orgId: actor.org.id,
          anyStatus: true
        },
        { readFrom: ReadFrom.Primary }
      );
      if (!orgAccess?.isActive) {
        throw new BadRequestError({
          message: "The target member is not an active member of this organization, so access was not granted."
        });
      }
      const projectGrants = await actorGrantsService.getActorGrants(
        {
          actor: principalActor,
          scope: { scope: AccessScope.Project, orgId: actor.org.id, projectId }
        },
        { readFrom: ReadFrom.Primary }
      );
      if (!projectGrants.memberships.some((m) => m.isActive)) {
        const subjectLabel = actorType === PkiResourceMemberKind.User ? "user" : "machine identity";
        throw new BadRequestError({
          message: `This ${subjectLabel} can't be added here yet. Grant them access under Access Control first, then assign them to this ${PKI_RESOURCE_LABELS[resourceType].singular}.`
        });
      }
    }

    const alreadyDirectMemberMessage = `This member already has direct access to this ${PKI_RESOURCE_LABELS[resourceType].singular}. Use PATCH to update their role.`;

    const existing = await membershipService.getMember(scope, targetActor, { readFrom: ReadFrom.Primary });
    if (existing) {
      throw new BadRequestError({ message: alreadyDirectMemberMessage });
    }

    let saved: Membership;
    try {
      const { added } = await membershipService.addMembers({
        scope,
        actors: [targetActor],
        roles: [roleInput],
        builtInRoles: BUILTIN_PKI_RESOURCE_ROLES,
        plan: { customRoles: false, temporaryAccess: false },
        ifAlreadyMember: "refuse",
        parentAccess: { rootOrgId: actor.org.rootOrgId }
      });
      const [firstAdded] = added;
      saved = firstAdded;
    } catch (err) {
      if (hasPostgresErrorCode(err, DatabaseErrorCode.UniqueViolation)) {
        throw new BadRequestError({ message: alreadyDirectMemberMessage });
      }
      throw err;
    }

    const details = await $buildDetailsMap([saved]);
    const grant = $toGrant(saved, details, new Date());
    if (!grant) {
      throw new BadRequestError({ message: "Could not save access grant." });
    }
    return { grant, resourceName: resource.name, actorLabel: formatActorLabel(grant) };
  };

  const updateAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId,
    membershipId,
    role
  }: TUpdatePkiResourceAccessDTO) => {
    const normalizedResourceId = resourceId.toLowerCase();
    const resource = await $assertResourceExistsInProject({
      resourceType,
      resourceId: normalizedResourceId,
      projectId
    });

    const permission = await pkiResourcePermissionService.getResourcePermission(
      { actor, projectId, resourceType, resourceId: normalizedResourceId },
      { readFrom: ReadFrom.Primary }
    );
    permission.assert({
      action: PkiResourcePermissionActions.ManageAccess,
      subject: PKI_RESOURCE_PERMISSION_SUB[resourceType]
    });

    const scope = {
      scope: RESOURCE_SCOPE,
      orgId: actor.org.id,
      projectId,
      resourceType,
      resourceId: normalizedResourceId
    } as const;
    const existing = await membershipService.getMemberById(membershipId, { readFrom: ReadFrom.Primary });
    if (!existing || !existing.isInScope(scope)) {
      throw new NotFoundError({ message: `Access grant with ID '${membershipId}' not found.` });
    }

    const roleInput: TRoleInput = { role, isTemporary: false };
    const { membership: saved } = await membershipService.changeMembership({
      membershipId,
      roles: [roleInput],
      builtInRoles: BUILTIN_PKI_RESOURCE_ROLES,
      plan: { customRoles: false, temporaryAccess: false },
      mustRetainRole: buildRetainAdmin({ projectId, resourceType, resourceId: normalizedResourceId })
    });

    const details = await $buildDetailsMap([saved]);
    const grant = $toGrant(saved, details, new Date());
    if (!grant) {
      throw new BadRequestError({ message: "Could not update access grant." });
    }
    return { grant, resourceName: resource.name, actorLabel: formatActorLabel(grant) };
  };

  const revokeAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId,
    membershipId
  }: TRevokePkiResourceAccessDTO) => {
    const normalizedResourceId = resourceId.toLowerCase();
    const resource = await $assertResourceExistsInProject({
      resourceType,
      resourceId: normalizedResourceId,
      projectId
    });

    const permission = await pkiResourcePermissionService.getResourcePermission(
      { actor, projectId, resourceType, resourceId: normalizedResourceId },
      { readFrom: ReadFrom.Primary }
    );
    permission.assert({
      action: PkiResourcePermissionActions.ManageAccess,
      subject: PKI_RESOURCE_PERMISSION_SUB[resourceType]
    });

    const scope = {
      scope: RESOURCE_SCOPE,
      orgId: actor.org.id,
      projectId,
      resourceType,
      resourceId: normalizedResourceId
    } as const;

    const existing = await membershipService.getMemberById(membershipId, { readFrom: ReadFrom.Primary });
    if (!existing || !existing.isInScope(scope)) {
      throw new NotFoundError({ message: `Access grant with ID '${membershipId}' not found.` });
    }

    const details = await $buildDetailsMap([existing]);
    const existingGrant = $toGrant(existing, details, new Date());
    const actorType = toMemberKind(existing.actor.type);
    const actorLabel = existingGrant ? formatActorLabel(existingGrant) : existing.actor.id;

    const { removed } = await membershipService.removeMembers({
      scope,
      membershipIds: [membershipId],
      mustRetainRole: buildRetainAdmin({ projectId, resourceType, resourceId: normalizedResourceId })
    });
    if (!removed.length) {
      throw new NotFoundError({ message: `Access grant with ID '${membershipId}' not found.` });
    }

    return {
      membershipId,
      resourceName: resource.name,
      actorType,
      actorId: existing.actor.id,
      actorLabel
    };
  };

  const grantActorsFullAccess: TPkiResourceAccessService["grantActorsFullAccess"] = async (
    { orgId, rootOrgId, projectId, resourceType, resourceId, userIds = [], identityIds = [], groupIds = [] },
    tx
  ) => {
    const normalizedResourceId = resourceId.toLowerCase();
    const actors: Actor[] = [
      ...[...new Set(userIds)].map((id) => Actor.user(id)),
      ...[...new Set(identityIds)].map((id) => Actor.identity(id)),
      ...[...new Set(groupIds)].map((id) => Actor.group(id))
    ];
    if (!actors.length) return;
    await membershipService.within(sealKnexTransaction(tx)).addMembers({
      scope: { scope: RESOURCE_SCOPE, orgId, projectId, resourceType, resourceId: normalizedResourceId },
      actors,
      roles: [{ role: ResourceMembershipRole.Admin, isTemporary: false }],
      customRoleIds: new Map(),
      ifAlreadyMember: "skip",
      parentAccess: { rootOrgId: rootOrgId ?? orgId }
    });
  };

  const grantCreatorFullAccess: TPkiResourceAccessService["grantCreatorFullAccess"] = async (
    { orgId, projectId, resourceType, resourceId, actor },
    tx
  ) => {
    if (actor.principal.type === ActorType.USER) {
      await grantActorsFullAccess(
        { orgId, rootOrgId: actor.org.rootOrgId, projectId, resourceType, resourceId, userIds: [actor.principal.id] },
        tx
      );
    } else if (actor.principal.type === ActorType.IDENTITY) {
      await grantActorsFullAccess(
        {
          orgId,
          rootOrgId: actor.org.rootOrgId,
          projectId,
          resourceType,
          resourceId,
          identityIds: [actor.principal.id]
        },
        tx
      );
    }
  };

  const deleteAllResourceGrants: TPkiResourceAccessService["deleteAllResourceGrants"] = async (
    { orgId, projectId, resourceType, resourceId },
    tx
  ) => {
    await membershipService.within(sealKnexTransaction(tx)).removeAllInScope({
      scope: RESOURCE_SCOPE,
      orgId,
      projectId,
      resourceType,
      resourceId
    });
  };

  return {
    listMyRoles,
    listAccess,
    grantAccess,
    updateAccess,
    revokeAccess,
    grantCreatorFullAccess,
    grantActorsFullAccess,
    deleteAllResourceGrants
  };
};
