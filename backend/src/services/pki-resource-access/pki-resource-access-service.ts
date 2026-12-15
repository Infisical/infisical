import type { Knex } from "knex";

import { PkiResourceRole, RESOURCE_SCOPE, ResourceType } from "@app/db/schemas";
import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  TPkiManagedResourceType,
  TPkiResourcePermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  Membership,
  TemporaryAccess,
  TMembershipService,
  TRetainRole,
  TRoleInput
} from "@app/domains/platform/access-control/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { TCertificatePolicyDALFactory } from "@app/services/certificate-policy/certificate-policy-dal";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { TIdentityDALFactory } from "@app/services/identity/identity-dal";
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
  pkiResourcePermissionService: TPkiResourcePermissionService;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">;
  certificatePolicyDAL: Pick<TCertificatePolicyDALFactory, "findById">;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findById">;
  userDAL: Pick<TUserDALFactory, "find">;
  identityDAL: Pick<TIdentityDALFactory, "find">;
};

export interface TPkiResourceAccessService {
  listAccess(dto: TListPkiResourceAccessDTO): Promise<TPkiResourceAccessSummary>;
  grantAccess(dto: TGrantPkiResourceAccessDTO): Promise<TPkiResourceAccessGrant>;
  updateAccess(dto: TUpdatePkiResourceAccessDTO): Promise<TPkiResourceAccessGrant>;
  revokeAccess(dto: TRevokePkiResourceAccessDTO): Promise<{ membershipId: string }>;
  grantCreatorFullAccess(dto: TGrantCreatorFullAccessDTO, tx: Knex): Promise<void>;
  grantActorsFullAccess(
    input: {
      orgId: string;
      projectId: string;
      resourceType: TPkiManagedResourceType;
      resourceId: string;
      userIds?: string[];
      identityIds?: string[];
    },
    tx: Knex
  ): Promise<void>;
  deleteAllResourceGrants(
    input: { orgId: string; projectId: string; resourceType: TPkiManagedResourceType; resourceId: string },
    tx: Knex
  ): Promise<void>;
}

const BUILTIN_PKI_RESOURCE_ROLES: readonly string[] = [PkiResourceRole.Edit, PkiResourceRole.FullAccess];

const LAST_FULL_ACCESS_REFUSAL = (resourceType: TPkiManagedResourceType) =>
  `At least one permanent Full Access holder must remain on this ${PKI_RESOURCE_LABELS[resourceType].singular}.`;

const buildRetainFullAccess = ({
  projectId,
  resourceType,
  resourceId
}: {
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
}): TRetainRole => ({
  role: PkiResourceRole.FullAccess,
  scope: { scope: "resource", projectId, resourceType, resourceId },
  holders: { usersOnly: false, countsUnexpiredTemporary: false },
  enforced: "when-losing-a-holder",
  refusal: LAST_FULL_ACCESS_REFUSAL(resourceType)
});

const buildRoleInput = ({
  role,
  isTemporary = false,
  temporaryRange,
  temporaryAccessStartTime
}: {
  role: PkiResourceRole;
  isTemporary?: boolean;
  temporaryRange?: string;
  temporaryAccessStartTime?: string;
}): TRoleInput => {
  if (role === PkiResourceRole.FullAccess && isTemporary) {
    throw new BadRequestError({
      message: "Full Access must be permanent. Choose Edit for temporary access."
    });
  }
  if (isTemporary) {
    if (!temporaryRange) {
      throw new BadRequestError({
        message: "Temporary access requires a duration (temporaryRange)."
      });
    }
    const startTime = temporaryAccessStartTime ?? new Date().toISOString();
    const { endsAt } = TemporaryAccess.window(
      { temporaryRange, temporaryAccessStartTime: startTime },
      "Temporary access requires a valid start time and duration."
    );
    if (endsAt <= new Date()) {
      throw new BadRequestError({
        message: "The temporary access window has already expired."
      });
    }
    return {
      role,
      isTemporary: true,
      temporaryRange,
      temporaryAccessStartTime: startTime
    };
  }
  return {
    role,
    isTemporary: false
  };
};

export const pkiResourceAccessServiceFactory = ({
  membershipService,
  pkiResourcePermissionService,
  certificateAuthorityDAL,
  certificatePolicyDAL,
  certificateProfileDAL,
  userDAL,
  identityDAL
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
      const ca = await certificateAuthorityDAL.findById(resourceId);
      if (!ca || ca.projectId !== projectId) {
        throw new NotFoundError({ message: `Certificate authority with ID '${resourceId}' not found.` });
      }
      return { id: ca.id, name: ca.name };
    }
    if (resourceType === ResourceType.CertificatePolicy) {
      const policy = await certificatePolicyDAL.findById(resourceId);
      if (!policy || policy.projectId !== projectId) {
        throw new NotFoundError({ message: `Certificate policy with ID '${resourceId}' not found.` });
      }
      return { id: policy.id, name: policy.name };
    }
    const profile = await certificateProfileDAL.findById(resourceId);
    if (!profile || profile.projectId !== projectId) {
      throw new NotFoundError({ message: `${label} with ID '${resourceId}' not found.` });
    }
    return { id: profile.id, name: profile.slug };
  };

  const $buildDetailsMap = async (memberships: Membership[]) => {
    const userIds = [
      ...new Set(memberships.filter((m) => m.actor.type === ActorType.USER).map((m) => m.actor.id))
    ];
    const identityIds = [
      ...new Set(memberships.filter((m) => m.actor.type === ActorType.IDENTITY).map((m) => m.actor.id))
    ];

    const [users, identities] = await Promise.all([
      userIds.length ? userDAL.find({ $in: { id: userIds } }) : Promise.resolve([]),
      identityIds.length ? identityDAL.find({ $in: { id: identityIds } }) : Promise.resolve([])
    ]);

    const userMap = new Map(
      users.map((u) => {
        const fullName = [u.firstName, u.lastName].filter((p): p is string => Boolean(p?.trim())).join(" ") || null;
        return [u.id, { name: fullName, email: u.email ?? null, username: u.username ?? null }];
      })
    );
    const identityMap = new Map(identities.map((i) => [i.id, { name: i.name, authMethod: i.authMethod ?? null }]));
    return { userMap, identityMap };
  };

  const $toGrant = (
    membership: Membership,
    details: {
      userMap: Map<string, { name: string | null; email: string | null; username: string | null }>;
      identityMap: Map<string, { name: string; authMethod: string | null }>;
    },
    now: Date
  ): TPkiResourceAccessGrant | null => {
    if (!membership.isActive || membership.viaGroupId) return null;
    const activeRole = membership
      .activeRoles(now)
      .find(
        (r) => !r.customRoleId && (r.role === PkiResourceRole.FullAccess || r.role === PkiResourceRole.Edit)
      );
    if (!activeRole) return null;
    const json = activeRole.toJSON();
    const isUser = membership.actor.type === ActorType.USER;
    return {
      id: membership.id,
      actorType: isUser ? PkiResourceMemberKind.User : PkiResourceMemberKind.Identity,
      actorId: membership.actor.id,
      role: activeRole.role as PkiResourceRole,
      isTemporary: Boolean(json.isTemporary),
      temporaryMode: json.temporaryMode ?? null,
      temporaryRange: json.temporaryRange ?? null,
      temporaryAccessStartTime: json.temporaryAccessStartTime ?? null,
      temporaryAccessEndTime: json.temporaryAccessEndTime ?? null,
      details: isUser
        ? (details.userMap.get(membership.actor.id) ?? null)
        : (details.identityMap.get(membership.actor.id) ?? null),
      createdAt: membership.createdAt,
      updatedAt: membership.updatedAt
    };
  };

  const listAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId
  }: TListPkiResourceAccessDTO): Promise<TPkiResourceAccessSummary> => {
    await $assertResourceExistsInProject({ resourceType, resourceId, projectId });

    // Read from primary so the UI capability flags and listed grants always agree with write paths.
    const callerCapabilities = await pkiResourcePermissionService.getCallerCapabilities(
      { actor, projectId, resourceType, resourceId },
      { readFrom: ReadFrom.Primary }
    );

    const memberships = await membershipService.listMembers(
      {
        scope: RESOURCE_SCOPE,
        orgId: actor.org.id,
        projectId,
        resourceType,
        resourceId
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

    const fullAccessCount = grants.filter((g) => g.role === PkiResourceRole.FullAccess).length;
    const editCount = grants.filter((g) => g.role === PkiResourceRole.Edit).length;

    return {
      fullAccessCount,
      editCount,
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
    role,
    isTemporary,
    temporaryRange,
    temporaryAccessStartTime
  }: TGrantPkiResourceAccessDTO): Promise<TPkiResourceAccessGrant> => {
    await $assertResourceExistsInProject({ resourceType, resourceId, projectId });

    const permission = await pkiResourcePermissionService.getResourcePermission(
      { actor, projectId, resourceType, resourceId },
      { readFrom: ReadFrom.Primary }
    );
    permission.assert({
      action: PkiResourcePermissionActions.ManageAccess,
      subject: PKI_RESOURCE_PERMISSION_SUB[resourceType]
    });

    const roleInput = buildRoleInput({ role, isTemporary, temporaryRange, temporaryAccessStartTime });
    const targetActor = actorType === PkiResourceMemberKind.User ? Actor.user(actorId) : Actor.identity(actorId);
    const scope = {
      scope: RESOURCE_SCOPE,
      orgId: actor.org.id,
      projectId,
      resourceType,
      resourceId
    } as const;

    // Check if an existing membership row (including one with an expired temporary role) already exists.
    const existing = await membershipService.getMember(scope, targetActor, { readFrom: ReadFrom.Primary });
    let saved: Membership;
    if (existing) {
      const orgAccess = await membershipService.findEffectiveOrgMembership({
        actor: targetActor,
        orgId: actor.org.id
      });
      if (!orgAccess?.isActive) {
        throw new BadRequestError({
          message: "The target member is no longer an active member of this organization, so access was not granted."
        });
      }
      const res = await membershipService.changeMembership({
        membershipId: existing.id,
        roles: [roleInput],
        builtInRoles: BUILTIN_PKI_RESOURCE_ROLES,
        plan: { customRoles: false, temporaryAccess: true },
        isActive: true,
        mustRetainRole: buildRetainFullAccess({ projectId, resourceType, resourceId })
      });
      saved = res.membership;
    } else {
      const { added } = await membershipService.addMembers({
        scope,
        actors: [targetActor],
        roles: [roleInput],
        builtInRoles: BUILTIN_PKI_RESOURCE_ROLES,
        plan: { customRoles: false, temporaryAccess: true },
        ifAlreadyMember: "refuse",
        parentAccess: { rootOrgId: actor.org.rootOrgId }
      });
      saved = added[0];
    }

    const details = await $buildDetailsMap([saved]);
    const grant = $toGrant(saved, details, new Date());
    if (!grant) {
      throw new BadRequestError({ message: "The temporary access window has already expired." });
    }
    return grant;
  };

  const updateAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId,
    membershipId,
    role,
    isTemporary,
    temporaryRange,
    temporaryAccessStartTime
  }: TUpdatePkiResourceAccessDTO): Promise<TPkiResourceAccessGrant> => {
    await $assertResourceExistsInProject({ resourceType, resourceId, projectId });

    const permission = await pkiResourcePermissionService.getResourcePermission(
      { actor, projectId, resourceType, resourceId },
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
      resourceId
    } as const;
    const existing = await membershipService.getMemberById(membershipId, { readFrom: ReadFrom.Primary });
    if (!existing || !existing.isInScope(scope) || existing.viaGroupId) {
      throw new NotFoundError({ message: `Access grant with ID '${membershipId}' not found.` });
    }

    const roleInput = buildRoleInput({ role, isTemporary, temporaryRange, temporaryAccessStartTime });
    const { membership: saved } = await membershipService.changeMembership({
      membershipId,
      roles: [roleInput],
      builtInRoles: BUILTIN_PKI_RESOURCE_ROLES,
      plan: { customRoles: false, temporaryAccess: true },
      mustRetainRole: buildRetainFullAccess({ projectId, resourceType, resourceId })
    });

    const details = await $buildDetailsMap([saved]);
    const grant = $toGrant(saved, details, new Date());
    if (!grant) {
      throw new BadRequestError({ message: "The temporary access window has already expired." });
    }
    return grant;
  };

  const revokeAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId,
    membershipId
  }: TRevokePkiResourceAccessDTO): Promise<{ membershipId: string }> => {
    await $assertResourceExistsInProject({ resourceType, resourceId, projectId });

    const permission = await pkiResourcePermissionService.getResourcePermission(
      { actor, projectId, resourceType, resourceId },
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
      resourceId
    } as const;

    const existing = await membershipService.getMemberById(membershipId, { readFrom: ReadFrom.Primary });
    if (!existing || !existing.isInScope(scope) || existing.viaGroupId) {
      throw new NotFoundError({ message: `Access grant with ID '${membershipId}' not found.` });
    }

    await membershipService.removeMembers({
      scope,
      membershipIds: [membershipId],
      mustRetainRole: buildRetainFullAccess({ projectId, resourceType, resourceId })
    });

    return { membershipId };
  };

  const grantActorsFullAccess: TPkiResourceAccessService["grantActorsFullAccess"] = async (
    { orgId, projectId, resourceType, resourceId, userIds = [], identityIds = [] },
    tx
  ) => {
    const actors: Actor[] = [
      ...[...new Set(userIds)].map((id) => Actor.user(id)),
      ...[...new Set(identityIds)].map((id) => Actor.identity(id))
    ];
    if (!actors.length) return;
    await membershipService.within(sealKnexTransaction(tx)).addMembers({
      scope: { scope: RESOURCE_SCOPE, orgId, projectId, resourceType, resourceId },
      actors,
      roles: [{ role: PkiResourceRole.FullAccess, isTemporary: false }],
      customRoleIds: new Map(),
      ifAlreadyMember: "skip"
    });
  };

  const grantCreatorFullAccess: TPkiResourceAccessService["grantCreatorFullAccess"] = async (
    { orgId, projectId, resourceType, resourceId, actor },
    tx
  ) => {
    if (actor.principal.type === ActorType.USER) {
      await grantActorsFullAccess(
        { orgId, projectId, resourceType, resourceId, userIds: [actor.principal.id] },
        tx
      );
    } else if (actor.principal.type === ActorType.IDENTITY) {
      await grantActorsFullAccess(
        { orgId, projectId, resourceType, resourceId, identityIds: [actor.principal.id] },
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
    listAccess,
    grantAccess,
    updateAccess,
    revokeAccess,
    grantCreatorFullAccess,
    grantActorsFullAccess,
    deleteAllResourceGrants
  };
};
