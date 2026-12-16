import { Knex } from "knex";

import { AccessScope, AccessScopeData, TMemberships } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Actor, Membership, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
  TAccessTokenService,
  TIdentityService
} from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrgIdentityMembershipService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { ProjectMemberKind, TProjectMembershipService } from "@app/domains/platform/project-management/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { TActorInput } from "@app/lib/types";
import { invalidateFolderAccessCache } from "@app/services/folder-permission/folder-permission-fns";

import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
import { TProjectAccessRevokeServiceFactory, TRevokedProjectAccess } from "../membership/project-access-revoke-service";
import { auditRevokedProjectAccess } from "../org/org-access-fns";
import { TOrgDALFactory } from "../org/org-dal";
import { OrgAccessRemovalCause } from "../org/org-membership-events";
import { ApplicationMemberKind } from "../pki-application/pki-application-types";
import { validateIdentityUpdateForSuperAdminPrivileges } from "../super-admin/super-admin-fns";

export type TDeleteMembershipIdentityDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    identityId: string;
  };
};

export type TDeleteIdentityDTO = {
  id: string;
  isActorSuperAdmin?: boolean;
} & TActorInput;

type TMembershipIdentityServiceFactoryDep = {
  membershipService: Pick<TMembershipService, "within" | "getMemberById">;
  orgIdentityMembershipService: Pick<
    TOrgIdentityMembershipService,
    "authorizeIdentityRemoval" | "assertCanManageIdentity"
  >;
  projectMembershipService: Pick<TProjectMembershipService, "authorizeRemoval" | "within">;
  orgDAL: Pick<TOrgDALFactory, "findById" | "transaction">;
  machineIdentityService: Pick<TIdentityService, "deleteOwnedOrgIdentity" | "findById" | "findIdentityMembership">;
  orgPermissionService: TOrgPermissionService;
  instanceConfigService: TInstanceConfigService;
  usageMeteringService: TUsageMeteringService;
  applicationMembershipCleanupService: Pick<
    TApplicationMembershipCleanupServiceFactory,
    "cleanupActorApplicationMemberships"
  >;
  keyStore: Pick<TKeyStoreFactory, "incrementSeededWithExpiry">;
  alertLifecycleService: Pick<TAlertLifecycleService, "within">;
  accessTokenService: Pick<TAccessTokenService, "within" | "bumpRevocationVersion">;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

export type TMembershipIdentityServiceFactory = ReturnType<typeof membershipIdentityServiceFactory>;

// Removal only: it spans Organizations, Project Management, Access Control, Machine Identities, Alerting and the PKI
// application cleanup in one tx. Org Management and Project Management serve the rest of an identity's memberships,
// and Machine Identities deletes an identity the actor's org owns.
export const membershipIdentityServiceFactory = ({
  membershipService,
  orgIdentityMembershipService,
  projectMembershipService,
  orgDAL,
  machineIdentityService,
  usageMeteringService,
  applicationMembershipCleanupService,
  keyStore,
  alertLifecycleService,
  accessTokenService,
  projectAccessRevokeService,
  auditLogService,
  orgPermissionService,
  instanceConfigService
}: TMembershipIdentityServiceFactoryDep) => {
  const $findIdentity = async (identityId: string) => {
    const identity = await requestMemoize(requestMemoKeys.identityFindById(identityId), async () =>
      (await machineIdentityService.findById(identityId))?.toJSON()
    );
    if (!identity) throw new NotFoundError({ message: `Machine identity with ID '${identityId}' not found` });
    return identity;
  };

  const $assertNotProjectScoped = async (identityId: string) => {
    const identity = await $findIdentity(identityId);
    if (identity.projectId) {
      throw new BadRequestError({ message: "Failed to create organization membership for a project scoped identity" });
    }
  };

  // Takes an identity out of an org in the caller's tx: its rows there, its rows in the groups the org owns,
  // and everything the org granted it. Bump its revocation version and audit `revoked` after commit.
  const $removeIdentityFromOrg = async ({ identityId, orgId }: { identityId: string; orgId: string }, tx: Knex) => {
    const org = await orgDAL.findById(orgId, tx);
    const memberships = membershipService.within(sealKnexTransaction(tx));
    await memberships.lockOrgAccess({ rootOrgId: org?.rootOrgId ?? orgId, actorIds: [identityId] });
    await memberships.deleteAttributes({ orgId, actor: Actor.identity(identityId) });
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
    // Also removes its privileges and emits the org membership removal in this tx.
    await memberships.removeMembers({
      scope: { scope: AccessScope.Organization, orgId },
      actors: [Actor.identity(identityId)]
    });

    // Durable deny atomic with the org-membership removal.
    await accessTokenService.within(sealKnexTransaction(tx)).insertOrgMembershipRevocation({ identityId, orgId });
    await alertLifecycleService
      .within(sealKnexTransaction(tx))
      .deleteAlertsForResource({ orgId, resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE, resourceId: identityId });

    return revoked;
  };

  const removeIdentityFromOrg = async ({ identityId, orgId }: { identityId: string; orgId: string }) => {
    const revoked = await orgDAL.transaction((tx) => $removeIdentityFromOrg({ identityId, orgId }, tx));
    await accessTokenService.bumpRevocationVersion(identityId);
    await auditRevokedProjectAccess({ auditLogService, revoked, reason: OrgAccessRemovalCause.RemovedFromOrg });
  };

  // DELETE /api/v1/identities/:id. An identity the actor's org owns is deleted; one inherited from a parent org is only
  // removed from this org.
  const deleteIdentity = async ({ actor, id, isActorSuperAdmin }: TDeleteIdentityDTO) => {
    const identity = await requestMemoize(requestMemoKeys.identityFindById(id), async () =>
      (await machineIdentityService.findById(id))?.toJSON()
    );
    if (identity?.orgId === actor.org.id) {
      return machineIdentityService.deleteOwnedOrgIdentity({ actor, identityId: id });
    }

    const identityOrgMembership = await machineIdentityService.findIdentityMembership({
      scope: { scope: AccessScope.Organization, orgId: actor.org.id },
      identityId: id
    });
    if (!identityOrgMembership || !identity) {
      throw new NotFoundError({ message: `Failed to find identity with id ${id}` });
    }

    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: identityOrgMembership.scopeOrgId });
    permission.assert({ action: OrgPermissionIdentityActions.Delete, subject: OrgPermissionSubjects.Identity });

    const targetPermissions = await orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: Membership.boundedSlugsOf(identityOrgMembership.roles),
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: OrgPermissionIdentityActions.Delete,
      subject: OrgPermissionSubjects.Identity,
      held: targetPermissions,
      message: "Failed to remove a more privileged identity from the organization"
    });

    await validateIdentityUpdateForSuperAdminPrivileges(instanceConfigService, id, isActorSuperAdmin);

    if (identityOrgMembership.identity.projectId) {
      throw new BadRequestError({ message: `Identity is managed by project` });
    }

    await orgIdentityMembershipService.assertCanManageIdentity({
      actor,
      identityOrgId: identityOrgMembership.identity.orgId
    });
    await removeIdentityFromOrg({ identityId: id, orgId: actor.org.id });

    usageMeteringService.emit(identityOrgMembership.scopeOrgId, Meter.Identities);
    // Removing the identity from the org cascades its project and group memberships, so the secret-manager and
    // PAM identity meters change too.
    usageMeteringService.emit(identityOrgMembership.scopeOrgId, Meter.SecretIdentities);
    usageMeteringService.emit(identityOrgMembership.scopeOrgId, Meter.PamIdentities);
    return { ...identity, orgId: identityOrgMembership.scopeOrgId };
  };

  const $authorizeOrgRemoval = async (dto: TDeleteMembershipIdentityDTO): Promise<TMemberships> => {
    const { identityId } = dto.selector;
    const { membershipId } = await orgIdentityMembershipService.authorizeIdentityRemoval({
      actor: dto.actor,
      identityId,
      assertIdentity: async () => {
        const identity = await $findIdentity(identityId);
        if (identity.orgId !== dto.actor.org.rootOrgId) {
          throw new BadRequestError({ message: "Only identities from parent organization can do this operation" });
        }
        if (identity.orgId === dto.actor.org.id) {
          throw new BadRequestError({ message: "Identity cannot exist as orphan" });
        }
        await $assertNotProjectScoped(identityId);
      }
    });
    const membership = await membershipService.getMemberById(membershipId);
    // Removed by someone else since the check.
    if (!membership) throw new BadRequestError({ message: "Identity doesn't have membership" });
    const { roles: _roles, ...row } = membership.toJSON();
    return row;
  };

  const $authorizeProjectRemoval = async (dto: TDeleteMembershipIdentityDTO) => {
    if (dto.scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    const { identityId } = dto.selector;
    return projectMembershipService.authorizeRemoval({
      actor: dto.actor,
      projectId: dto.scopeData.projectId,
      kind: ProjectMemberKind.Identity,
      member: Actor.identity(identityId),
      checkTarget: async () => {
        const identity = await $findIdentity(identityId);
        if (identity.projectId) {
          throw new BadRequestError({ message: "Failed to delete project membership for a project scoped identity" });
        }
        return { identityId };
      }
    });
  };

  // On org removal the identity's project rows in the org are revoked here; the event only lets the reconcile
  // consumer confirm nothing's left.
  const deleteMembership = async (dto: TDeleteMembershipIdentityDTO) => {
    const { scopeData } = dto;
    const orgMembership = scopeData.scope === AccessScope.Organization ? await $authorizeOrgRemoval(dto) : undefined;
    const projectRemoval = scopeData.scope === AccessScope.Project ? await $authorizeProjectRemoval(dto) : undefined;

    let revoked: TRevokedProjectAccess[] = [];

    const membershipDoc = await orgDAL.transaction(async (tx) => {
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

      await alertLifecycleService.within(sealKnexTransaction(tx)).deleteAlertsForResource({
        orgId: scopeData.orgId,
        projectId: scopeData.projectId,
        resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
        resourceId: dto.selector.identityId
      });

      return doc;
    });

    // After commit, so a cached deny re-checks against the removal.
    if (scopeData.scope === AccessScope.Organization) {
      await accessTokenService.bumpRevocationVersion(dto.selector.identityId);
      await auditRevokedProjectAccess({ auditLogService, revoked, reason: OrgAccessRemovalCause.RemovedFromOrg });
    }

    // Removing an identity from a project drops a direct member; removing it from the org cascades its
    // project + group memberships. Either way the secret-manager and PAM identity meters change.
    usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    if (scopeData.scope === AccessScope.Project) {
      await invalidateFolderAccessCache(keyStore, scopeData.projectId);
    }

    return { membership: membershipDoc };
  };

  return {
    deleteMembership,
    deleteIdentity
  };
};
