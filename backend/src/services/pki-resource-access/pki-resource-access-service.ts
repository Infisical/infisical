import type { Knex } from "knex";

import { AccessScope, RESOURCE_SCOPE, ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import {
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

import { assertPkiResourcePermission } from "./assert-pki-resource-access";
import {
  PKI_RESOURCE_LABELS,
  PkiResourceMemberKind,
  TGrantCreatorFullAccessDTO,
  TGrantPkiResourceAccessDTO,
  TListPkiResourceAccessDTO,
  TPkiResourceAccessGrant,
  TPkiResourceAccessRosterGrant,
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
  listAccess(dto: TListPkiResourceAccessDTO): Promise<TPkiResourceAccessSummary & { resourceName: string }>;
  grantAccess(
    dto: TGrantPkiResourceAccessDTO
  ): Promise<{ grant: TPkiResourceAccessGrant; resourceName: string; targetLabel: string }>;
  updateAccess(
    dto: TUpdatePkiResourceAccessDTO
  ): Promise<{ grant: TPkiResourceAccessGrant; resourceName: string; targetLabel: string }>;
  revokeAccess(dto: TRevokePkiResourceAccessDTO): Promise<{
    membershipId: string;
    resourceName: string;
    targetType: PkiResourceMemberKind;
    targetId: string;
    targetLabel: string;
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

const TARGET_WORDS: Record<PkiResourceMemberKind, { noun: string; isNot: string; possessive: string; object: string }> =
  {
    [PkiResourceMemberKind.User]: { noun: "user", isNot: "they aren't", possessive: "their", object: "them" },
    [PkiResourceMemberKind.Identity]: { noun: "machine identity", isNot: "it isn't", possessive: "its", object: "it" },
    [PkiResourceMemberKind.Group]: { noun: "group", isNot: "it isn't", possessive: "its", object: "it" }
  };

const NO_LIVE_PRODUCT_ROLE_REFUSAL = (kind: PkiResourceMemberKind, resourceType: TPkiManagedResourceType) => {
  const { noun, isNot, possessive, object } = TARGET_WORDS[kind];
  return `This ${noun} has no active Certificate Manager role (${isNot} in Certificate Manager, ${possessive} temporary role expired, or ${possessive} only role is No Access), so access was not granted. Give ${object} an active Certificate Manager role under Access Control, then assign ${object} to this ${PKI_RESOURCE_LABELS[resourceType].singular}.`;
};

// memberships.scopeResourceId is text and actor ids are compared as strings, so every id is lowercased here, once.
// Store calls take only these, so a raw id from a route or another service can't reach them.
type TPkiResourceScope = {
  readonly scope: typeof RESOURCE_SCOPE;
  readonly orgId: string;
  readonly projectId: string;
  readonly resourceType: TPkiManagedResourceType;
  readonly resourceId: string;
} & { readonly normalized: "pki-resource-scope" };

type TPkiActor = Actor & { readonly normalized: "pki-actor" };

const pkiResourceScope = ({
  orgId,
  projectId,
  resourceType,
  resourceId
}: {
  orgId: string;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
}) =>
  ({
    scope: RESOURCE_SCOPE,
    orgId,
    projectId,
    resourceType,
    resourceId: resourceId.toLowerCase()
  }) as TPkiResourceScope;

const pkiActor = (actorType: PkiResourceMemberKind, actorId: string): TPkiActor => {
  const id = actorId.toLowerCase();
  if (actorType === PkiResourceMemberKind.User) return Actor.user(id) as TPkiActor;
  if (actorType === PkiResourceMemberKind.Identity) return Actor.identity(id) as TPkiActor;
  return Actor.group(id) as TPkiActor;
};

enum ProductAccess {
  Live = "live",
  NotInOrg = "not-in-org",
  NotInProduct = "not-in-product"
}

type TJudgedAdmins = NonNullable<TRetainRole["judgedHolders"]>;

const buildRetainAdmin = (scope: TPkiResourceScope, judgedAdmins: TJudgedAdmins): TRetainRole => ({
  role: ResourceMembershipRole.Admin,
  scope: {
    scope: "resource",
    projectId: scope.projectId,
    resourceType: scope.resourceType,
    resourceId: scope.resourceId
  },
  holders: { usersOnly: false, countsUnexpiredTemporary: false },
  judgedHolders: judgedAdmins,
  enforced: "when-losing-a-holder",
  refusal: LAST_ADMIN_REFUSAL(scope.resourceType)
});

const toMemberKind = (actorType: TActorKind): PkiResourceMemberKind => {
  if (actorType === ActorType.USER) return PkiResourceMemberKind.User;
  if (actorType === ActorType.IDENTITY) return PkiResourceMemberKind.Identity;
  return PkiResourceMemberKind.Group;
};

const formatTargetLabel = (grant: TPkiResourceAccessGrant): string => {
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
  const $assertResourceExistsInProject = async ({ resourceType, resourceId, projectId }: TPkiResourceScope) => {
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

  const $resourcePermission = (actor: TListPkiResourceAccessDTO["actor"], scope: TPkiResourceScope) =>
    pkiResourcePermissionService.getResourcePermission(
      { actor, projectId: scope.projectId, resourceType: scope.resourceType, resourceId: scope.resourceId },
      { readFrom: ReadFrom.Primary }
    );

  const $assertManageAccess = async (
    actor: TListPkiResourceAccessDTO["actor"],
    scope: TPkiResourceScope,
    resourceName: string
  ) =>
    assertPkiResourcePermission(await $resourcePermission(actor, scope), {
      resourceType: scope.resourceType,
      resourceName,
      action: PkiResourcePermissionActions.ManageAccess
    });

  // The one rule for whether a grant target, or a resource Admin, can act: an active org member holding a live
  // Product role (directly or through a group), as PkiResourcePermissionService.holdsLiveProductRole defines it.
  const $productAccess = async (scope: TPkiResourceScope, target: Actor): Promise<ProductAccess> => {
    const productScope = { scope: AccessScope.Project, orgId: scope.orgId, projectId: scope.projectId } as const;
    if (target.isGroup) {
      const orgMembership = await membershipService.getMember(
        { scope: AccessScope.Organization, orgId: scope.orgId },
        target,
        { readFrom: ReadFrom.Primary }
      );
      if (!orgMembership?.isActive) return ProductAccess.NotInOrg;
      const productMembership = await membershipService.getMember(productScope, target, {
        readFrom: ReadFrom.Primary
      });
      return productMembership && PkiResourcePermissionService.holdsLiveProductRole([productMembership])
        ? ProductAccess.Live
        : ProductAccess.NotInProduct;
    }
    const principal = target as TPrincipalActor;
    const orgAccess = await membershipService.findEffectiveOrgMembership(
      { actor: principal, orgId: scope.orgId, anyStatus: true },
      { readFrom: ReadFrom.Primary }
    );
    if (!orgAccess?.isActive) return ProductAccess.NotInOrg;
    const productGrants = await actorGrantsService.getActorGrants(
      { actor: principal, scope: productScope },
      { readFrom: ReadFrom.Primary }
    );
    return PkiResourcePermissionService.holdsLiveProductRole(productGrants.memberships)
      ? ProductAccess.Live
      : ProductAccess.NotInProduct;
  };

  // Judged before the write, since Access Control can't tell who can act. The last-Admin lock then counts only Admin
  // rows still there and judged able to act, and treats any Admin row not judged unable (one promoted after this read)
  // as one the change would lose, so two Admins demoting each other, or a concurrent handoff, can't leave none.
  const $judgeAdmins = async (scope: TPkiResourceScope, memberships?: Membership[]): Promise<TJudgedAdmins> => {
    const admins = (
      memberships ?? (await membershipService.listMembers(scope, undefined, { readFrom: ReadFrom.Primary }))
    ).filter((membership) => membership.holdsPermanently(ResourceMembershipRole.Admin));
    const access = await Promise.all(admins.map((membership) => $productAccess(scope, membership.actor)));
    return {
      canAct: admins.filter((_, i) => access[i] === ProductAccess.Live).map((membership) => membership.id),
      cannotAct: admins.filter((_, i) => access[i] !== ProductAccess.Live).map((membership) => membership.id)
    };
  };

  const listMyRoles: TPkiResourceAccessService["listMyRoles"] = ({ actor, projectId, resourceType }) =>
    pkiResourcePermissionService.getMyResourceRoles({ actor, projectId, resourceType });

  const listAccess = async ({ actor, projectId, resourceType, resourceId }: TListPkiResourceAccessDTO) => {
    const scope = pkiResourceScope({ orgId: actor.org.id, projectId, resourceType, resourceId });
    const resource = await $assertResourceExistsInProject(scope);

    // Assert Read on primary before loading the access roster (blocks delegated OAuth tokens that get none()).
    const permission = await $resourcePermission(actor, scope);
    assertPkiResourcePermission(permission, {
      resourceType,
      resourceName: resource.name,
      action: PkiResourcePermissionActions.Read
    });

    const callerCapabilities = PkiResourcePermissionService.capabilitiesFromPermission(resourceType, permission);

    const memberships = await membershipService.listMembers(scope, undefined, { readFrom: ReadFrom.Primary });

    const now = new Date();
    // The same function as the last-Admin rule, so the UI locks exactly the Admin rows the API would refuse to remove
    // or demote.
    const [details, adminsWhoCanAct] = await Promise.all([
      $buildDetailsMap(memberships),
      $judgeAdmins(scope, memberships).then(({ canAct }) => new Set(canAct))
    ]);
    const grants: TPkiResourceAccessRosterGrant[] = [];
    for (const m of memberships) {
      const grant = $toGrant(m, details, now);
      if (grant) grants.push({ ...grant, countsAsAdmin: adminsWhoCanAct.has(m.id) });
    }

    return {
      adminCount: adminsWhoCanAct.size,
      callerCapabilities,
      grants,
      resourceName: resource.name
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
    const scope = pkiResourceScope({ orgId: actor.org.id, projectId, resourceType, resourceId });
    const resource = await $assertResourceExistsInProject(scope);
    await $assertManageAccess(actor, scope, resource.name);

    const roleInput: TRoleInput = { role, isTemporary: false };
    const targetActor = pkiActor(actorType, actorId);

    // Matching Applications, so a recipient is never left locked out of GET or web paths.
    const access = await $productAccess(scope, targetActor);
    if (access === ProductAccess.NotInOrg) {
      throw new BadRequestError({
        message:
          actorType === PkiResourceMemberKind.Group
            ? "The target group does not belong to this organization, so access was not granted."
            : "The target member is not an active member of this organization, so access was not granted."
      });
    }
    if (access === ProductAccess.NotInProduct) {
      throw new BadRequestError({ message: NO_LIVE_PRODUCT_ROLE_REFUSAL(actorType, resourceType) });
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
    return { grant, resourceName: resource.name, targetLabel: formatTargetLabel(grant) };
  };

  const updateAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId,
    membershipId,
    role
  }: TUpdatePkiResourceAccessDTO) => {
    const scope = pkiResourceScope({ orgId: actor.org.id, projectId, resourceType, resourceId });
    const resource = await $assertResourceExistsInProject(scope);
    await $assertManageAccess(actor, scope, resource.name);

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
      mustRetainRole: buildRetainAdmin(scope, await $judgeAdmins(scope))
    });

    const details = await $buildDetailsMap([saved]);
    const grant = $toGrant(saved, details, new Date());
    if (!grant) {
      throw new BadRequestError({ message: "Could not update access grant." });
    }
    return { grant, resourceName: resource.name, targetLabel: formatTargetLabel(grant) };
  };

  const revokeAccess = async ({
    actor,
    projectId,
    resourceType,
    resourceId,
    membershipId
  }: TRevokePkiResourceAccessDTO) => {
    const scope = pkiResourceScope({ orgId: actor.org.id, projectId, resourceType, resourceId });
    const resource = await $assertResourceExistsInProject(scope);
    await $assertManageAccess(actor, scope, resource.name);

    const existing = await membershipService.getMemberById(membershipId, { readFrom: ReadFrom.Primary });
    if (!existing || !existing.isInScope(scope)) {
      throw new NotFoundError({ message: `Access grant with ID '${membershipId}' not found.` });
    }

    const [details, judgedAdmins] = await Promise.all([$buildDetailsMap([existing]), $judgeAdmins(scope)]);
    const existingGrant = $toGrant(existing, details, new Date());
    const targetLabel = existingGrant ? formatTargetLabel(existingGrant) : existing.actor.id;

    const { removed } = await membershipService.removeMembers({
      scope,
      membershipIds: [membershipId],
      mustRetainRole: buildRetainAdmin(scope, judgedAdmins)
    });
    if (!removed.length) {
      throw new NotFoundError({ message: `Access grant with ID '${membershipId}' not found.` });
    }

    return {
      membershipId,
      resourceName: resource.name,
      targetType: toMemberKind(existing.actor.type),
      targetId: existing.actor.id,
      targetLabel
    };
  };

  const grantActorsFullAccess: TPkiResourceAccessService["grantActorsFullAccess"] = async (
    { orgId, rootOrgId, projectId, resourceType, resourceId, userIds = [], identityIds = [], groupIds = [] },
    tx
  ) => {
    const actorsOf = (kind: PkiResourceMemberKind, ids: string[]) =>
      [...new Set(ids.map((id) => id.toLowerCase()))].map((id) => pkiActor(kind, id));
    const actors = [
      ...actorsOf(PkiResourceMemberKind.User, userIds),
      ...actorsOf(PkiResourceMemberKind.Identity, identityIds),
      ...actorsOf(PkiResourceMemberKind.Group, groupIds)
    ];
    if (!actors.length) return;
    await membershipService.within(sealKnexTransaction(tx)).addMembers({
      scope: pkiResourceScope({ orgId, projectId, resourceType, resourceId }),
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
    await membershipService
      .within(sealKnexTransaction(tx))
      .removeAllInScope(pkiResourceScope({ orgId, projectId, resourceType, resourceId }));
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
