import { Knex } from "knex";

import { AccessScope, ProjectMembershipRole, TemporaryPermissionMode, TMembershipRolesInsert } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { ActorRef, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { Meter, PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgMembershipService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { groupBy } from "@app/lib/fn";
import { ms } from "@app/lib/ms";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { TAlertServiceFactory } from "@app/services/alert/alert-service";
import { IDENTITY_AUTHENTICATION_RESOURCE_TYPE } from "@app/services/alert/providers/identity-credential-alert-provider";
import { invalidateFolderAccessCache } from "@app/services/folder-permission/folder-permission-fns";
import { getIdentityActiveLockoutAuthMethods } from "@app/services/identity/identity-fns";

import { TAdditionalPrivilegeDALFactory } from "../additional-privilege/additional-privilege-dal";
import { TIdentityAccessTokenServiceFactory } from "../identity-access-token/identity-access-token-service";
import { TIdentityDALFactory } from "../identity/identity-dal";
import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
import { assertProductWillRetainAdmin, assertSecretsTemporaryAccessAllowed } from "../membership/membership-fns";
import { TMembershipRoleDALFactory } from "../membership/membership-role-dal";
import { TProjectAccessRevokeServiceFactory, TRevokedProjectAccess } from "../membership/project-access-revoke-service";
import { auditRevokedProjectAccess, lockAndAssertActiveOrgAccess } from "../org/org-access-fns";
import { TOrgDALFactory } from "../org/org-dal";
import { OrgAccessRemovalCause } from "../org/org-membership-events";
import { ApplicationMemberKind } from "../pki-application/pki-application-types";
import { TProjectDALFactory } from "../project/project-dal";
import { TRoleDALFactory } from "../role/role-dal";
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
  membershipIdentityDAL: TMembershipIdentityDALFactory;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "insertMany" | "delete">;
  roleDAL: Pick<TRoleDALFactory, "find">;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  orgDAL: Pick<TOrgDALFactory, "findById" | "findActorsWithActiveOrgAccess" | "lockActorsForOrgAccess">;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "delete">;
  identityDAL: Pick<TIdentityDALFactory, "findById">;
  licenseService: TLicenseService;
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
  membershipIdentityDAL,
  roleDAL,
  membershipRoleDAL,
  orgPermissionService,
  projectPermissionService,
  secretsPermissionService,
  orgDAL,
  additionalPrivilegeDAL,
  identityDAL,
  licenseService,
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
    [AccessScope.Organization]: newOrgMembershipIdentityFactory({
      orgPermissionService,
      identityDAL,
      membershipIdentityDAL
    }),
    [AccessScope.Project]: newProjectMembershipIdentityFactory({
      membershipIdentityDAL,
      orgDAL,
      projectPermissionService,
      secretsPermissionService,
      identityDAL,
      projectDAL
    })
  };

  const $findIdentity = (identityId: string) =>
    requestMemoize(requestMemoKeys.identityFindById(identityId), () => identityDAL.findById(identityId));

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
    const factory = scopeFactory[scopeData.scope];

    const hasNoPermanentRole = data.roles.every((el) => el.isTemporary);
    if (hasNoPermanentRole) {
      throw new BadRequestError({
        message: "Identity must have at least one permanent role"
      });
    }
    const isInvalidTemporaryRole = data.roles.some((el) => {
      if (el.isTemporary) {
        if (!el.temporaryAccessStartTime || !el.temporaryRange) {
          return true;
        }
      }
      return false;
    });
    if (isInvalidTemporaryRole) {
      throw new BadRequestError({
        message: "Temporary role must have access start time and range"
      });
    }

    await assertSecretsTemporaryAccessAllowed({
      licenseService,
      projectDAL,
      scope: scopeData.scope,
      projectId: scopeData.scope === AccessScope.Project ? scopeData.projectId : undefined,
      orgId: scopeData.orgId,
      roles: data.roles
    });

    const scopeDatabaseFields = factory.getScopeDatabaseFields(dto.scopeData);
    await factory.onCreateMembershipIdentityGuard(dto);

    const customInputRoles = data.roles.filter((el) => factory.isCustomRole(el.role));
    const hasCustomRole = customInputRoles.length > 0;
    if (hasCustomRole) {
      const plan = await licenseService.getPlan(scopeData.orgId);
      if (!plan?.has(PlanFeature.Rbac))
        throw new BadRequestError({
          message:
            "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
        });
    }

    const scopeField = factory.getScopeField(dto.scopeData);
    const customRoles = hasCustomRole
      ? await roleDAL.find({
          [scopeField.key]: scopeField.value,
          $in: { slug: customInputRoles.map(({ role }) => role) }
        })
      : [];
    if (customRoles.length !== customInputRoles.length) {
      throw new NotFoundError({ message: "One or more custom roles not found" });
    }

    const customRolesGroupBySlug = groupBy(customRoles, ({ slug }) => slug);

    const membership = await membershipIdentityDAL.transaction(async (tx) => {
      if (scopeData.scope === AccessScope.Project) {
        await lockAndAssertActiveOrgAccess({ orgDAL, orgId: scopeData.orgId, identityIds: [dto.data.identityId] }, tx);
      }
      const existingMembership = await membershipIdentityDAL.findOne(
        {
          scope: scopeData.scope,
          ...scopeDatabaseFields,
          actorIdentityId: dto.data.identityId
        },
        tx
      );
      if (existingMembership)
        throw new BadRequestError({
          message: "Identity is already a member"
        });

      const doc = await membershipIdentityDAL.create(
        {
          scope: scopeData.scope,
          ...scopeDatabaseFields,
          actorIdentityId: dto.data.identityId
        },
        tx
      );

      const roleDocs: TMembershipRolesInsert[] = [];
      data.roles.forEach((membershipRole) => {
        const isCustomRole = Boolean(customRolesGroupBySlug?.[membershipRole.role]?.[0]);
        if (membershipRole.isTemporary) {
          const relativeTimeInMs = membershipRole.temporaryRange ? ms(membershipRole.temporaryRange) : null;
          roleDocs.push({
            membershipId: doc.id,
            role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
            customRoleId: customRolesGroupBySlug[membershipRole.role]
              ? customRolesGroupBySlug[membershipRole.role][0].id
              : null,
            isTemporary: true,
            temporaryMode: TemporaryPermissionMode.Relative,
            temporaryRange: membershipRole.temporaryRange,
            temporaryAccessStartTime: new Date(membershipRole.temporaryAccessStartTime as string),
            temporaryAccessEndTime: new Date(
              new Date(membershipRole.temporaryAccessStartTime as string).getTime() + (relativeTimeInMs as number)
            )
          });
        } else {
          roleDocs.push({
            membershipId: doc.id,
            role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
            customRoleId: customRolesGroupBySlug[membershipRole.role]
              ? customRolesGroupBySlug[membershipRole.role][0].id
              : null
          });
        }
      });
      await membershipRoleDAL.insertMany(roleDocs, tx);
      return doc;
    });

    // Adding an identity to a project changes the secret-manager and PAM identity meters (a direct member).
    if (scopeData.scope === AccessScope.Project) {
      usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
      usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
      await invalidateFolderAccessCache(keyStore, scopeData.projectId);
    }
    return { membership };
  };

  const updateMembership = async (dto: TUpdateMembershipIdentityDTO) => {
    if (dto.scopeData.scope === AccessScope.Organization) return $updateOrgMembership(dto);
    const { scopeData, data } = dto;
    const factory = scopeFactory[scopeData.scope];

    await factory.onUpdateMembershipIdentityGuard(dto);

    const customInputRoles = data.roles.filter((el) => factory.isCustomRole(el.role));
    const hasCustomRole = customInputRoles.length > 0;
    if (hasCustomRole) {
      const plan = await licenseService.getPlan(scopeData.orgId);
      if (!plan?.has(PlanFeature.Rbac))
        throw new BadRequestError({
          message:
            "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
        });
    }

    const hasNoPermanentRole = data.roles.every((el) => el.isTemporary);
    if (hasNoPermanentRole) {
      throw new BadRequestError({
        message: "Identity must have at least one permanent role"
      });
    }
    const isInvalidTemporaryRole = data.roles.some((el) => {
      if (el.isTemporary) {
        if (!el.temporaryAccessStartTime || !el.temporaryRange) {
          return true;
        }
      }
      return false;
    });
    if (isInvalidTemporaryRole) {
      throw new BadRequestError({
        message: "Temporary role must have access start time and range"
      });
    }

    await assertSecretsTemporaryAccessAllowed({
      licenseService,
      projectDAL,
      scope: scopeData.scope,
      projectId: scopeData.scope === AccessScope.Project ? scopeData.projectId : undefined,
      orgId: scopeData.orgId,
      roles: data.roles
    });

    const scopeDatabaseFields = factory.getScopeDatabaseFields(dto.scopeData);
    const existingMembership = await membershipIdentityDAL.findOne({
      scope: scopeData.scope,
      ...scopeDatabaseFields,
      actorIdentityId: dto.selector.identityId
    });
    if (!existingMembership)
      throw new BadRequestError({
        message: "Identity doesn't have membership"
      });

    const scopeField = factory.getScopeField(dto.scopeData);
    const customRoles = hasCustomRole
      ? await roleDAL.find({
          [scopeField.key]: scopeField.value,
          $in: { slug: customInputRoles.map(({ role }) => role) }
        })
      : [];
    if (customRoles.length !== customInputRoles.length) {
      throw new NotFoundError({ message: "One or more custom roles not found" });
    }

    const customRolesGroupBySlug = groupBy(customRoles, ({ slug }) => slug);

    const membershipDoc = await membershipIdentityDAL.transaction(async (tx) => {
      // The project advisory lock before the row lock, the order every other caller takes: a product-route
      // change holding the advisory lock needs KEY SHARE on this row, so the reverse order deadlocks.
      const newIsActive = data.isActive ?? existingMembership.isActive;
      const newRolesHavePermanentAdmin =
        newIsActive && data.roles.some((r) => r.role === ProjectMembershipRole.Admin && !r.isTemporary);
      if (!newRolesHavePermanentAdmin && scopeData.scope === AccessScope.Project) {
        await assertProductWillRetainAdmin({
          project: await projectDAL.findById(scopeData.projectId, tx),
          excludeMembershipIds: [existingMembership.id],
          tx
        });
      }
      const currentMembership = await membershipIdentityDAL.findByIdForUpdate(existingMembership.id, tx);
      if (!currentMembership) {
        throw new BadRequestError({ message: "Identity doesn't have membership" });
      }

      const doc =
        typeof data.isActive === "undefined"
          ? currentMembership
          : await membershipIdentityDAL.updateById(
              existingMembership.id,
              {
                isActive: data.isActive
              },
              tx
            );

      const roleDocs: TMembershipRolesInsert[] = [];
      data.roles.forEach((membershipRole) => {
        const isCustomRole = Boolean(customRolesGroupBySlug?.[membershipRole.role]?.[0]);
        if (membershipRole.isTemporary) {
          const relativeTimeInMs = membershipRole.temporaryRange ? ms(membershipRole.temporaryRange) : null;
          roleDocs.push({
            membershipId: doc.id,
            role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
            customRoleId: customRolesGroupBySlug[membershipRole.role]
              ? customRolesGroupBySlug[membershipRole.role][0].id
              : null,
            isTemporary: true,
            temporaryMode: TemporaryPermissionMode.Relative,
            temporaryRange: membershipRole.temporaryRange,
            temporaryAccessStartTime: new Date(membershipRole.temporaryAccessStartTime as string),
            temporaryAccessEndTime: new Date(
              new Date(membershipRole.temporaryAccessStartTime as string).getTime() + (relativeTimeInMs as number)
            )
          });
        } else {
          roleDocs.push({
            membershipId: doc.id,
            role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
            customRoleId: customRolesGroupBySlug[membershipRole.role]
              ? customRolesGroupBySlug[membershipRole.role][0].id
              : null
          });
        }
      });
      await membershipRoleDAL.delete(
        {
          membershipId: doc.id
        },
        tx
      );
      const insertedRoleDocs = await membershipRoleDAL.insertMany(roleDocs, tx);
      return { ...doc, roles: insertedRoleDocs };
    });

    return { membership: membershipDoc };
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
    const factory = scopeFactory[dto.scopeData.scope];
    await factory.onDeleteMembershipIdentityGuard(dto);

    const existingMembership = await membershipIdentityDAL.findOne({
      scope: dto.scopeData.scope,
      ...factory.getScopeDatabaseFields(dto.scopeData),
      actorIdentityId: dto.selector.identityId
    });
    if (!existingMembership)
      throw new BadRequestError({
        message: "Identity doesn't have membership"
      });

    if (existingMembership.actorIdentityId === dto.actor.principal.id)
      throw new BadRequestError({
        message: "You can't delete your own membership"
      });
    return existingMembership;
  };

  const deleteMembership = async (dto: TDeleteMembershipIdentityDTO, externalTx?: Knex) => {
    const { scopeData } = dto;
    const existingMembership =
      scopeData.scope === AccessScope.Organization
        ? await $authorizeOrgRemoval(dto)
        : await $authorizeProjectRemoval(dto);

    let revoked: TRevokedProjectAccess[] = [];

    const performDelete = async (tx: Knex) => {
      if (scopeData.scope === AccessScope.Organization) {
        revoked = await $removeIdentityFromOrg({ identityId: dto.selector.identityId, orgId: scopeData.orgId }, tx);
        return existingMembership;
      }

      await assertProductWillRetainAdmin({
        project: await projectDAL.findById(scopeData.projectId, tx),
        excludeMembershipIds: [existingMembership.id],
        tx
      });

      await additionalPrivilegeDAL.delete(
        { actorIdentityId: dto.selector.identityId, projectId: scopeData.projectId },
        tx
      );
      await membershipRoleDAL.delete({ membershipId: existingMembership.id }, tx);
      const doc = await membershipIdentityDAL.deleteById(existingMembership.id, tx);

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
