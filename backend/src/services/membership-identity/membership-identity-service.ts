import { Knex } from "knex";

import { AccessScope } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { ActorRef, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgMembershipService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { ProjectMemberKind, TProjectMembershipService } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { TAlertServiceFactory } from "@app/services/alert/alert-service";
import { IDENTITY_AUTHENTICATION_RESOURCE_TYPE } from "@app/services/alert/providers/identity-credential-alert-provider";
import { invalidateFolderAccessCache } from "@app/services/folder-permission/folder-permission-fns";
import { getIdentityActiveLockoutAuthMethods } from "@app/services/identity/identity-fns";

import { TIdentityAccessTokenServiceFactory } from "../identity-access-token/identity-access-token-service";
import { TIdentityDALFactory } from "../identity/identity-dal";
import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
import { TProjectAccessRevokeServiceFactory, TRevokedProjectAccess } from "../membership/project-access-revoke-service";
import { auditRevokedProjectAccess } from "../org/org-access-fns";
import { TOrgDALFactory } from "../org/org-dal";
import { OrgAccessRemovalCause } from "../org/org-membership-events";
import { ApplicationMemberKind } from "../pki-application/pki-application-types";
import { TProjectDALFactory } from "../project/project-dal";
import { TMembershipIdentityDALFactory } from "./membership-identity-dal";
import {
  TCreateMembershipIdentityDTO,
  TDeleteMembershipIdentityDTO,
  TGetMembershipIdentityByIdentityIdDTO,
  TListMembershipIdentityDTO,
  TUpdateMembershipIdentityDTO
} from "./membership-identity-types";
import { newOrgMembershipIdentityFactory } from "./org/org-membership-identity-factory";
import { newProjectMembershipIdentityFactory } from "./project/project-membership-identity-factory";

type TMembershipIdentityServiceFactoryDep = {
  membershipService: Pick<TMembershipService, "within">;
  orgMembershipService: TOrgMembershipService;
  projectMembershipService: Pick<
    TProjectMembershipService,
    "assertRolesAllowed" | "authorizeAdd" | "authorizeUpdate" | "authorizeRemoval" | "within"
  >;
  membershipIdentityDAL: TMembershipIdentityDALFactory;
  orgPermissionService: TOrgPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  orgDAL: Pick<TOrgDALFactory, "findById" | "findActorsWithActiveOrgAccess" | "lockActorsForOrgAccess">;
  identityDAL: Pick<TIdentityDALFactory, "findById">;
  usageMeteringService: TUsageMeteringService;
  applicationMembershipCleanupService: Pick<
    TApplicationMembershipCleanupServiceFactory,
    "cleanupActorApplicationMemberships"
  >;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  keyStore: Pick<TKeyStoreFactory, "sortedSetRangeByScore" | "incrementSeededWithExpiry">;
  alertService: Pick<TAlertServiceFactory, "deleteAlertsForResource">;
  identityAccessTokenService: Pick<
    TIdentityAccessTokenServiceFactory,
    "insertOrgMembershipRevocationMarker" | "removeOrgMembershipRevocationMarkers" | "bumpIdentityRevocationVersion"
  >;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

export type TMembershipIdentityServiceFactory = ReturnType<typeof membershipIdentityServiceFactory>;

export const membershipIdentityServiceFactory = ({
  membershipService,
  orgMembershipService,
  projectMembershipService,
  membershipIdentityDAL,
  orgPermissionService,
  secretsPermissionService,
  orgDAL,
  identityDAL,
  usageMeteringService,
  applicationMembershipCleanupService,
  projectDAL,
  keyStore,
  alertService,
  identityAccessTokenService,
  projectAccessRevokeService,
  auditLogService
}: TMembershipIdentityServiceFactoryDep) => {
  const scopeFactory = {
    [AccessScope.Organization]: newOrgMembershipIdentityFactory({ orgPermissionService }),
    [AccessScope.Project]: newProjectMembershipIdentityFactory({ secretsPermissionService })
  };

  const $findIdentity = (identityId: string) =>
    requestMemoize(requestMemoKeys.identityFindById(identityId), () => identityDAL.findById(identityId));

  // Same add rule as everywhere else (findActorsWithActiveOrgAccess). Reconcile revokes the row if the group path goes.
  const $assertIdentityInOrg = async (identityId: string, orgId: string) => {
    const withOrgAccess = await orgDAL.findActorsWithActiveOrgAccess({ orgId, userIds: [], identityIds: [identityId] });
    if (!withOrgAccess.identityIds.has(identityId)) {
      throw new BadRequestError({
        message: `Machine identity '${identityId}' is not an active member of this organization`
      });
    }
  };

  const $assertNotProjectScoped = async (identityId: string) => {
    const identityDetails = await $findIdentity(identityId);
    if (identityDetails.projectId) {
      throw new BadRequestError({ message: "Failed to create organization membership for a project scoped identity" });
    }
  };

  // The org decides who may add the identity and what it may hold; the identity checks and the revocation markers
  // stay here, the markers in the same transaction as the membership.
  const $createOrgMembership = async (dto: TCreateMembershipIdentityDTO) => {
    const { identityId } = dto.data;
    const addition = await orgMembershipService.authorizeIdentityAdd({
      actor: dto.actor,
      identityId,
      roles: dto.data.roles,
      assertIdentity: async () => {
        const identityDetails = await $findIdentity(identityId);
        if (identityDetails.orgId !== dto.actor.org.rootOrgId) {
          throw new BadRequestError({ message: "Only identities from parent organization can be invited" });
        }
        await $assertNotProjectScoped(identityId);
      }
    });

    const membership = await membershipIdentityDAL.transaction(async (tx) => {
      await orgMembershipService.within(sealKnexTransaction(tx)).addMember(addition);
      // Re-adding an identity that was previously removed must lift the org-scoped
      // token revocation, atomically with the membership insert.
      await identityAccessTokenService.removeOrgMembershipRevocationMarkers({
        identityId,
        orgId: addition.orgId,
        tx
      });
      return membershipIdentityDAL.findOne(
        { scope: AccessScope.Organization, scopeOrgId: addition.orgId, actorIdentityId: identityId },
        tx
      );
    });

    // Post-commit, so cached membership denies re-check against the restored state.
    await identityAccessTokenService.bumpIdentityRevocationVersion({ identityId });
    return { membership };
  };

  const $updateOrgMembership = async (dto: TUpdateMembershipIdentityDTO) => {
    const { identityId } = dto.selector;
    const change = await orgMembershipService.authorizeIdentityUpdate({
      actor: dto.actor,
      identityId,
      roles: dto.data.roles,
      isActive: dto.data.isActive,
      assertIdentity: () => $assertNotProjectScoped(identityId)
    });

    let shouldRevokeOrgTokens = false;
    let shouldRestoreOrgTokens = false;
    const membershipDoc = await membershipIdentityDAL.transaction(async (tx) => {
      const { wasActive, membership } = await orgMembershipService.within(sealKnexTransaction(tx)).applyChange(change);
      shouldRevokeOrgTokens = dto.data.isActive === false && wasActive !== false;
      shouldRestoreOrgTokens = dto.data.isActive === true && wasActive === false;

      if (shouldRevokeOrgTokens) {
        await identityAccessTokenService.insertOrgMembershipRevocationMarker({ identityId, orgId: change.orgId, tx });
      }
      if (shouldRestoreOrgTokens) {
        await identityAccessTokenService.removeOrgMembershipRevocationMarkers({ identityId, orgId: change.orgId, tx });
      }
      return membership;
    });

    if (shouldRevokeOrgTokens || shouldRestoreOrgTokens) {
      await identityAccessTokenService.bumpIdentityRevocationVersion({ identityId });
    }
    return { membership: membershipDoc };
  };

  const createMembership = async (dto: TCreateMembershipIdentityDTO) => {
    if (dto.scopeData.scope === AccessScope.Organization) return $createOrgMembership(dto);
    const { scopeData, data } = dto;
    if (scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    const { projectId } = scopeData;
    const { identityId } = data;

    await projectMembershipService.assertRolesAllowed({
      projectId,
      kind: ProjectMemberKind.Identity,
      roles: data.roles
    });
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId
    });
    const addition = await projectMembershipService.authorizeAdd({
      actor: dto.actor,
      permission,
      projectId,
      kind: ProjectMemberKind.Identity,
      roles: data.roles,
      checkTargets: async () => {
        await $assertIdentityInOrg(identityId, dto.actor.org.id);
        const identityDetails = await $findIdentity(identityId);
        if (identityDetails.projectId) {
          throw new BadRequestError({ message: "Failed to create project membership for a project scoped identity" });
        }
        return [{ identityId: identityDetails.id }];
      }
    });

    const [added] = await membershipIdentityDAL.transaction((tx) =>
      projectMembershipService.within(sealKnexTransaction(tx)).addMembers({
        addition,
        actors: [ActorRef.identity(identityId)],
        ifAlreadyMember: "refuse"
      })
    );
    const { roles: _roles, ...membership } = added.toJSON();

    // Adding an identity to a project changes the secret-manager and PAM identity meters (a direct member).
    usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    await invalidateFolderAccessCache(keyStore, projectId);
    return { membership };
  };

  const updateMembership = async (dto: TUpdateMembershipIdentityDTO) => {
    if (dto.scopeData.scope === AccessScope.Organization) return $updateOrgMembership(dto);
    const { scopeData, data } = dto;
    if (scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    const { projectId } = scopeData;
    const { identityId } = dto.selector;

    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId
    });
    const change = await projectMembershipService.authorizeUpdate({
      actor: dto.actor,
      permission,
      projectId,
      kind: ProjectMemberKind.Identity,
      member: ActorRef.identity(identityId),
      roles: data.roles,
      isActive: data.isActive,
      checkTarget: async () => {
        const identityDetails = await $findIdentity(identityId);
        if (identityDetails.projectId && identityDetails.projectId !== projectId) {
          throw new BadRequestError({ message: "Failed to update project membership for a project scoped identity" });
        }
        if (!identityDetails.projectId) await $assertIdentityInOrg(identityId, dto.actor.org.id);
        return { identityId };
      }
    });

    const membership = await membershipIdentityDAL.transaction((tx) =>
      projectMembershipService.within(sealKnexTransaction(tx)).applyChange(change)
    );
    const { roles, ...row } = membership.toJSON();
    return { membership: { ...row, roles: roles.map((role) => ({ ...role, membershipId: row.id })) } };
  };

  // Takes an identity out of an org in the caller's tx: its rows there, its rows in the groups the org owns,
  // and everything the org granted it. Bump its revocation version and audit `revoked` after commit.
  const $removeIdentityFromOrg = async ({ identityId, orgId }: { identityId: string; orgId: string }, tx: Knex) => {
    const org = await orgDAL.findById(orgId, tx);
    const memberships = membershipService.within(sealKnexTransaction(tx));
    await memberships.lockOrgAccess({ rootOrgId: org?.rootOrgId ?? orgId, actorIds: [identityId] });
    await memberships.deleteAttributes({ orgId, actor: ActorRef.identity(identityId) });
    // Group membership counts as org membership, so a row left in one of this org's groups would keep the
    // identity in the org with no way for an admin to see or remove it. A parent org's group linked in here
    // is the parent's to manage. Runs before the revoke so its personal value clear sees the identity out of
    // these groups, as the user exit in org-fns.ts does.
    await memberships.removeFromOrgOwnedGroups({ orgIds: [orgId], userIds: [], identityIds: [identityId] });
    // Runs before the membership delete below so the project rows it removes are the ones audited. It takes
    // everything, even on projects a group linked in from a parent org still reaches: that access belongs to
    // the parent org.
    const { revoked } = await projectAccessRevokeService.revokeActorsInOrgs(
      { orgIds: [orgId], identityIds: [identityId] },
      tx
    );
    // Takes the org row and its privileges, and emits the org membership removal in this transaction.
    await memberships.removeMembers({
      scope: { scope: AccessScope.Organization, orgId },
      actors: [ActorRef.identity(identityId)]
    });

    // Durable deny atomic with the org-membership removal.
    await identityAccessTokenService.insertOrgMembershipRevocationMarker({ identityId, orgId, tx });
    await alertService.deleteAlertsForResource(
      { orgId, resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE, resourceId: identityId },
      tx
    );

    return revoked;
  };

  const removeIdentityFromOrg = async ({ identityId, orgId }: { identityId: string; orgId: string }) => {
    const revoked = await membershipIdentityDAL.transaction((tx) => $removeIdentityFromOrg({ identityId, orgId }, tx));
    await identityAccessTokenService.bumpIdentityRevocationVersion({ identityId });
    await auditRevokedProjectAccess({ auditLogService, revoked, reason: OrgAccessRemovalCause.RemovedFromOrg });
  };

  // On org removal the identity's project rows in the org are revoked here; the event only lets the reconcile
  // consumer confirm nothing's left.
  const $authorizeOrgRemoval = async (dto: TDeleteMembershipIdentityDTO) => {
    const { identityId } = dto.selector;
    const { membershipId } = await orgMembershipService.authorizeIdentityRemoval({
      actor: dto.actor,
      identityId,
      assertIdentity: async () => {
        const identityDetails = await $findIdentity(identityId);
        if (identityDetails.orgId !== dto.actor.org.rootOrgId) {
          throw new BadRequestError({ message: "Only identities from parent organization can do this operation" });
        }
        if (identityDetails.orgId === dto.actor.org.id) {
          throw new BadRequestError({ message: "Identity cannot exist as orphan" });
        }
        await $assertNotProjectScoped(identityId);
      }
    });
    return membershipIdentityDAL.findById(membershipId);
  };

  const $authorizeProjectRemoval = async (dto: TDeleteMembershipIdentityDTO) => {
    if (dto.scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    const { identityId } = dto.selector;
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId: dto.scopeData.projectId
    });
    return projectMembershipService.authorizeRemoval({
      actor: dto.actor,
      permission,
      projectId: dto.scopeData.projectId,
      kind: ProjectMemberKind.Identity,
      member: ActorRef.identity(identityId),
      checkTarget: async () => {
        const identityDetails = await $findIdentity(identityId);
        if (identityDetails.projectId) {
          throw new BadRequestError({ message: "Failed to delete project membership for a project scoped identity" });
        }
        return { identityId };
      }
    });
  };

  const deleteMembership = async (dto: TDeleteMembershipIdentityDTO, externalTx?: Knex) => {
    const { scopeData } = dto;
    const orgMembership = scopeData.scope === AccessScope.Organization ? await $authorizeOrgRemoval(dto) : undefined;
    const projectRemoval = scopeData.scope === AccessScope.Project ? await $authorizeProjectRemoval(dto) : undefined;

    let revoked: TRevokedProjectAccess[] = [];

    const performDelete = async (tx: Knex) => {
      if (orgMembership) {
        revoked = await $removeIdentityFromOrg({ identityId: dto.selector.identityId, orgId: scopeData.orgId }, tx);
        return orgMembership;
      }
      if (!projectRemoval || scopeData.scope !== AccessScope.Project) {
        throw new BadRequestError({ message: "Expected a project scope" });
      }

      const [removed] = await projectMembershipService.within(sealKnexTransaction(tx)).removeMembers({
        scope: projectRemoval.scope,
        membershipIds: [projectRemoval.membershipId],
        retainAdmin: projectRemoval.retainAdmin
      });
      // Removed by someone else since the check.
      if (!removed) throw new BadRequestError({ message: "Identity doesn't have membership" });
      const { roles: _roles, ...doc } = removed.toJSON();

      await applicationMembershipCleanupService.cleanupActorApplicationMemberships(
        {
          projectId: scopeData.projectId,
          actorKind: ApplicationMemberKind.Identity,
          actorId: dto.selector.identityId
        },
        tx
      );

      await alertService.deleteAlertsForResource(
        {
          orgId: scopeData.orgId,
          projectId: scopeData.projectId,
          resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
          resourceId: dto.selector.identityId
        },
        tx
      );

      return doc;
    };

    const membershipDoc = externalTx
      ? await performDelete(externalTx)
      : await membershipIdentityDAL.transaction(performDelete);

    // The version bump must run after the delete commits. When we own the tx it
    // has already committed here; when the caller owns externalTx we cannot know when
    // it commits, so we return the pending bump for the caller to run post-commit.
    const needsRevocationBump = scopeData.scope === AccessScope.Organization;
    if (needsRevocationBump && !externalTx) {
      await identityAccessTokenService.bumpIdentityRevocationVersion({ identityId: dto.selector.identityId });
      await auditRevokedProjectAccess({ auditLogService, revoked, reason: OrgAccessRemovalCause.RemovedFromOrg });
    }

    // Removing an identity from a project drops a direct member; removing it from the org cascades its
    // project + group memberships. Either way the secret-manager and PAM identity meters change.
    usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    if (scopeData.scope === AccessScope.Project) {
      await invalidateFolderAccessCache(keyStore, scopeData.projectId);
    }

    if (needsRevocationBump && externalTx) {
      return {
        membership: membershipDoc,
        revocationBumpPending: { identityId: dto.selector.identityId },
        revokedProjectAccess: revoked
      };
    }
    return { membership: membershipDoc };
  };

  const listMemberships = async (dto: TListMembershipIdentityDTO) => {
    const { scopeData } = dto;
    const factory = scopeFactory[scopeData.scope];

    const listFilter = await factory.onListMembershipIdentityGuard(dto);
    const memberships = await membershipIdentityDAL.findIdentities({
      scopeData,
      filter: {
        limit: dto.data.limit,
        offset: dto.data.offset,
        name: dto.data.identityName
          ? {
              [SearchResourceOperators.$contains]: dto.data.identityName
            }
          : undefined,
        role: dto.data?.roles?.length
          ? {
              [SearchResourceOperators.$in]: dto.data.roles
            }
          : undefined
      }
    });
    const filtered = memberships.data.filter((el) => listFilter({ identityId: el.identity.id }));
    const withLockouts = await Promise.all(
      filtered.map(async (el) => ({
        ...el,
        identity: {
          ...el.identity,
          activeLockoutAuthMethods: await getIdentityActiveLockoutAuthMethods(el.identity.id, keyStore)
        }
      }))
    );
    return { ...memberships, data: withLockouts };
  };

  const getMembershipByIdentityId = async (dto: TGetMembershipIdentityByIdentityIdDTO) => {
    const { scopeData, selector } = dto;
    const factory = scopeFactory[scopeData.scope];

    await factory.onGetMembershipIdentityByIdentityIdGuard(dto);
    const membership = await membershipIdentityDAL.getIdentityById({
      scopeData,
      identityId: selector.identityId
    });
    if (!membership) throw new NotFoundError({ message: `Identity membership not found` });

    return {
      ...membership,
      identity: {
        ...membership.identity,
        activeLockoutAuthMethods: await getIdentityActiveLockoutAuthMethods(membership.identity.id, keyStore)
      }
    };
  };

  // It's a list of org identities, so at project scope only org identity read gates it, plus a check that
  // the project is in the org.
  const listAvailableIdentities = async (dto: TListMembershipIdentityDTO) => {
    const { scopeData } = dto;

    if (scopeData.scope === AccessScope.Project) {
      await scopeFactory[AccessScope.Organization].onListMembershipIdentityGuard({
        ...dto,
        scopeData: { scope: AccessScope.Organization, orgId: scopeData.orgId }
      });
      const project = await requestMemoize(requestMemoKeys.projectFindById(scopeData.projectId), () =>
        projectDAL.findById(scopeData.projectId)
      );
      if (project?.orgId !== scopeData.orgId) {
        throw new NotFoundError({ message: `Project with ID '${scopeData.projectId}' not found` });
      }
    } else {
      await scopeFactory[scopeData.scope].onListMembershipIdentityGuard(dto);
    }

    if (scopeData.scope !== AccessScope.Project && dto.actor.org.rootOrgId === dto.actor.org.id)
      return { identities: [] };

    const identities = await membershipIdentityDAL.listAvailableIdentities(dto.scopeData, dto.actor.org.rootOrgId);

    return { identities };
  };

  return {
    createMembership,
    updateMembership,
    deleteMembership,
    removeIdentityFromOrg,
    listMemberships,
    getMembershipByIdentityId,
    listAvailableIdentities
  };
};
