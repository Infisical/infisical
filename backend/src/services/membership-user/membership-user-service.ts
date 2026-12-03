import { Knex } from "knex";

import { AccessScope } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Actor, TMembershipRecord, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { ProjectMemberKind, TProjectMembershipService } from "@app/domains/platform/project-management/ce/module";
import { TFederatedAccountService } from "@app/domains/platform/user-accounts/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { unique } from "@app/lib/fn";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { invalidateFolderAccessCache } from "@app/services/folder-permission/folder-permission-fns";

import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
import { TProjectAccessRevokeServiceFactory } from "../membership/project-access-revoke-service";
import { TOrgDALFactory } from "../org/org-dal";
import { deleteOrgMembershipsFn } from "../org/org-fns";
import { ApplicationMemberKind } from "../pki-application/pki-application-types";
import { TProjectAccessRequestDALFactory } from "../project/project-access-request-dal";
import { TProjectDALFactory } from "../project/project-dal";
import { TSmtpService } from "../smtp/smtp-service";
import { TUserAliasDALFactory } from "../user-alias/user-alias-dal";
import { TUserDALFactory } from "../user/user-dal";
import { TMembershipUserDALFactory } from "./membership-user-dal";
import {
  TCreateMembershipUserDTO,
  TDeleteMembershipUserDTO,
  TGetMembershipUserByUserIdDTO,
  TListMembershipUserDTO,
  TUpdateMembershipUserDTO
} from "./membership-user-types";
import { newOrgMembershipUserFactory } from "./org/org-membership-user-factory";
import { newProjectMembershipUserFactory } from "./project/project-membership-user-factory";

type TMembershipUserServiceFactoryDep = {
  federatedAccountService: Pick<TFederatedAccountService, "queryOrgMemberAccounts">;
  membershipUserDAL: TMembershipUserDALFactory;
  orgDAL: Pick<
    TOrgDALFactory,
    | "findById"
    | "transaction"
    | "find"
    | "findActorsWithActiveOrgAccess"
    | "findActorsWithOrgAccess"
    | "lockActorsForOrgAccess"
  >;
  userDAL: TUserDALFactory;
  orgPermissionService: TOrgPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  usageMeteringService: TUsageMeteringService;
  userAliasDAL: TUserAliasDALFactory;
  smtpService: TSmtpService;
  projectDAL: TProjectDALFactory;
  projectAccessRequestDAL: TProjectAccessRequestDALFactory;
  applicationMembershipCleanupService: Pick<
    TApplicationMembershipCleanupServiceFactory,
    "cleanupActorApplicationMemberships"
  >;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  membershipService: Pick<TMembershipService, "within">;
  projectMembershipService: Pick<
    TProjectMembershipService,
    "assertRolesAllowed" | "authorizeAdd" | "authorizeUpdate" | "authorizeRemoval" | "within"
  >;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  keyStore: Pick<TKeyStoreFactory, "incrementSeededWithExpiry">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
};

export type TMembershipUserServiceFactory = ReturnType<typeof membershipUserServiceFactory>;

export const membershipUserServiceFactory = ({
  federatedAccountService,
  membershipUserDAL,
  userDAL,
  orgPermissionService,
  secretsPermissionService,
  orgDAL,
  userAliasDAL,
  usageMeteringService,
  smtpService,
  projectDAL,
  projectAccessRequestDAL,
  applicationMembershipCleanupService,
  projectAccessRevokeService,
  membershipService,
  projectMembershipService,
  auditLogService,
  keyStore,
  alertChannelRecipientDAL
}: TMembershipUserServiceFactoryDep) => {
  const scopeFactory = {
    [AccessScope.Organization]: newOrgMembershipUserFactory({ orgPermissionService, membershipUserDAL }),
    [AccessScope.Project]: newProjectMembershipUserFactory({
      orgDAL,
      secretsPermissionService,
      membershipUserDAL,
      projectDAL,
      smtpService,
      projectAccessRequestDAL
    })
  };
  const orgFactory = scopeFactory[AccessScope.Organization];

  const $resolveUsers = async (usernames: string[], orgId: string, rootOrgId?: string | null) => {
    const existingUsers = await userDAL.find({ $in: { username: usernames } });
    const unmatched = usernames.filter((username) => !existingUsers.some((el) => el.username === username));

    // Something that isn't a username may still be an IdP identifier we already recorded on the
    // member's SSO alias (a UPN, say). This is what lets a provisioning system that only knows IdP
    // identifiers name existing users. Has to run before the email validation below, since an
    // externalId needn't look like an email and "Invalid emails" would be a misleading failure.
    let aliasResolvedIdentifiers: string[] = [];
    if (unmatched.length) {
      const { resolved, ambiguousIdentifiers } = await federatedAccountService.queryOrgMemberAccounts({
        identifiers: unmatched,
        orgId,
        rootOrgId
      });

      if (ambiguousIdentifiers.length) {
        throw new BadRequestError({
          message: `Identifier(s) ${ambiguousIdentifiers
            .map((el) => `'${el}'`)
            .join(
              ", "
            )} match more than one SSO account in this organization. Invite the user by their email address instead, or contact support to resolve the duplicate.`
        });
      }

      // Track identifiers, not resolved usernames: an alias-resolved user's username is their
      // email, which is never the identifier that found them.
      aliasResolvedIdentifiers = [...resolved.keys()];
      existingUsers.push(...resolved.values());
    }

    const newUserEmails = unique(
      unmatched.filter((username) => !aliasResolvedIdentifiers.includes(username)).map((el) => el.toLowerCase()),
      (email) => email
    );
    const invalidEmails = newUserEmails.filter((el) => {
      try {
        validateEmail(el);
        return false;
      } catch (err) {
        return true;
      }
    });
    if (invalidEmails.length > 0) {
      throw new BadRequestError({ message: `Invalid emails: ${invalidEmails.join(", ")}` });
    }

    return { existingUsers: unique(existingUsers, (user) => user.id), newUserEmails };
  };

  // The legacy row shape: the membership with its role rows, which name their membership.
  const $toMembershipRow = ({ roles, ...membership }: TMembershipRecord) => ({
    ...membership,
    roles: roles.map((role) => ({ ...role, membershipId: membership.id }))
  });

  // Users the actor named must be active org members: a deactivated one is named as such, the rest as outsiders.
  const $assertUsersInOrg = async (
    orgId: string,
    users: { id: string; email?: string | null }[],
    newUserEmails: string[]
  ) => {
    const withOrgAccess = await orgDAL.findActorsWithActiveOrgAccess({
      orgId,
      userIds: users.map((el) => el.id),
      identityIds: []
    });
    const withoutActiveAccess = users.filter((el) => !withOrgAccess.userIds.has(el.id));
    if (!withoutActiveAccess.length && !newUserEmails.length) return;
    const withAnyAccess = await orgDAL.findActorsWithOrgAccess({
      orgId,
      userIds: withoutActiveAccess.map((el) => el.id),
      identityIds: []
    });
    const deactivatedUsers = withoutActiveAccess.filter((el) => withAnyAccess.userIds.has(el.id));
    if (deactivatedUsers.length) {
      throw new BadRequestError({
        message: `${deactivatedUsers.map((el) => `'${el.email}'`).join(", ")} ${
          deactivatedUsers.length === 1 ? "is" : "are"
        } deactivated in this organization. Reactivate them before adding them to this project.`
      });
    }
    throw new BadRequestError({
      message: `Users ${[...withoutActiveAccess.map((el) => el.email), ...newUserEmails].join(",")} not part of organization`
    });
  };

  const $createProjectMembership = async (dto: TCreateMembershipUserDTO) => {
    const { scopeData, data } = dto;
    if (scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    const { projectId } = scopeData;
    const factory = scopeFactory[AccessScope.Project];

    const orgDetails = await requestMemoize(requestMemoKeys.orgFindById(dto.actor.org.id), () =>
      orgDAL.findById(dto.actor.org.id)
    );
    await projectMembershipService.assertRolesAllowed({ projectId, kind: ProjectMemberKind.User, roles: data.roles });

    if (isDisposableEmail(data.usernames)) {
      throw new BadRequestError({ message: "Disposable emails are not allowed" });
    }
    const { existingUsers: users, newUserEmails } = await $resolveUsers(
      data.usernames.map((el) => sanitizeEmail(el)),
      dto.actor.org.id,
      orgDetails.rootOrgId
    );
    const existingMemberships = await membershipUserDAL.find({
      scope: AccessScope.Project,
      ...factory.getScopeDatabaseFields(scopeData),
      $in: { actorUserId: users.map((el) => el.id) }
    });
    const existingUserIds = new Set(existingMemberships.map((el) => el.actorUserId as string));
    if (!newUserEmails.length && users.every((user) => existingUserIds.has(user.id))) return { memberships: [] };
    const newExistingUsers = users.filter((user) => !existingUserIds.has(user.id));

    const addition = await projectMembershipService.authorizeAdd({
      actor: dto.actor,
      projectId,
      kind: ProjectMemberKind.User,
      roles: data.roles,
      beforeRoleRules: () => $assertUsersInOrg(dto.actor.org.id, newExistingUsers, newUserEmails),
      checkTargets: async () => newExistingUsers.map((user) => ({ userEmail: user.email ?? undefined }))
    });

    const added = await membershipUserDAL.transaction((tx) =>
      projectMembershipService.within(sealKnexTransaction(tx)).addMembers({
        addition,
        actors: newExistingUsers.map((user) => Actor.user(user.id)),
        ifAlreadyMember: "skip"
      })
    );
    const addedUserIds = new Set(added.map((membership) => membership.actor.id));
    const memberships = added.map((membership) => {
      const { roles: _roles, ...row } = membership.toJSON();
      return row;
    });

    const { signUpTokens } = await factory.onCreateMembershipComplete(
      dto,
      newExistingUsers.filter((user) => addedUserIds.has(user.id))
    );

    // Adding a user to a project changes the secret-manager and PAM identity meters (a direct member).
    usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    await invalidateFolderAccessCache(keyStore, projectId);
    return { memberships, signUpTokens };
  };

  const $updateProjectMembership = async (dto: TUpdateMembershipUserDTO) => {
    const { scopeData, data } = dto;
    if (scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    const { projectId } = scopeData;

    const change = await projectMembershipService.authorizeUpdate({
      actor: dto.actor,
      projectId,
      kind: ProjectMemberKind.User,
      member: Actor.user(dto.selector.userId),
      roles: data.roles.map((role) => ({ ...role, isTemporary: Boolean(role.isTemporary) })),
      isActive: data.isActive,
      checkTarget: async () => {
        const targetUser = await requestMemoize(requestMemoKeys.userFindById(dto.selector.userId), () =>
          userDAL.findById(dto.selector.userId)
        );
        if (!targetUser) {
          throw new NotFoundError({ message: `User not found for project membership update` });
        }
        return { userEmail: targetUser.email || undefined };
      }
    });

    const membership = await membershipUserDAL.transaction((tx) =>
      projectMembershipService.within(sealKnexTransaction(tx)).applyChange(change)
    );
    return { membership: $toMembershipRow(membership.toJSON()) };
  };

  const $deleteProjectMembership = async (dto: TDeleteMembershipUserDTO, externalTx?: Knex) => {
    const { scopeData } = dto;
    if (scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    const { projectId } = scopeData;
    const { userId } = dto.selector;

    const removal = await projectMembershipService.authorizeRemoval({
      actor: dto.actor,
      projectId,
      kind: ProjectMemberKind.User,
      member: Actor.user(userId),
      checkTarget: async () => {
        const targetUser = await requestMemoize(requestMemoKeys.userFindById(userId), () => userDAL.findById(userId));
        return { userEmail: targetUser?.email || undefined };
      }
    });

    const performDelete = async (tx: Knex) => {
      const [removed] = await projectMembershipService.within(sealKnexTransaction(tx)).removeMembers({
        scope: removal.scope,
        membershipIds: [removal.membershipId],
        retainAdmin: removal.retainAdmin
      });
      // Removed by someone else since the check.
      if (!removed) throw new BadRequestError({ message: "User doesn't have membership" });
      // After the membership delete: clearing Agent Vault personal values keeps them for anyone still a project admin.
      await applicationMembershipCleanupService.cleanupActorApplicationMemberships(
        { projectId, actorKind: ApplicationMemberKind.User, actorId: userId },
        tx
      );
      await alertChannelRecipientDAL.pruneOutOfScopeRecipients({ userIds: [userId] }, tx);
      const { roles: _roles, ...row } = removed.toJSON();
      return row;
    };

    const membershipDoc = externalTx
      ? await performDelete(externalTx)
      : await membershipUserDAL.transaction(performDelete);

    usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    await invalidateFolderAccessCache(keyStore, projectId);
    return { membership: membershipDoc };
  };

  const createMembership = (dto: TCreateMembershipUserDTO) => $createProjectMembership(dto);

  // Every route updates a project membership; org members are updated through orgService.updateOrgMembership.
  const updateMembership = (dto: TUpdateMembershipUserDTO) => $updateProjectMembership(dto);

  const deleteMembership = async (dto: TDeleteMembershipUserDTO, externalTx?: Knex) => {
    if (dto.scopeData.scope === AccessScope.Project) return $deleteProjectMembership(dto, externalTx);
    const { scopeData } = dto;
    const factory = orgFactory;

    await factory.onDeleteMembershipUserGuard(dto);

    const scopeDatabaseFields = factory.getScopeDatabaseFields(dto.scopeData);
    const existingMembership = await membershipUserDAL.findOne({
      scope: scopeData.scope,
      ...scopeDatabaseFields,
      actorUserId: dto.selector.userId
    });
    if (!existingMembership)
      throw new BadRequestError({
        message: "User doesn't have membership"
      });

    if (existingMembership.actorUserId === dto.actor.principal.id)
      throw new BadRequestError({
        message: "You can't delete your own membership"
      });

    // The last-admin guard runs inside deleteOrgMembershipsFn's own transaction so the advisory lock and count are
    // race-safe with the delete itself.
    const [membershipDoc] = await deleteOrgMembershipsFn({
      orgMembershipIds: [existingMembership.id],
      orgId: dto.actor.org.id,
      orgDAL,
      membershipService,
      userAliasDAL,
      usageMeteringService,
      userId: dto.actor.principal.id,
      projectAccessRevokeService,
      auditLogService
    });

    // Removing a user from a project drops a direct member; removing them from the org cascades their
    // project + group memberships. Either way the secret-manager and PAM identity meters change.
    usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    return { membership: membershipDoc };
  };

  const listMemberships = async (dto: TListMembershipUserDTO) => {
    const { scopeData } = dto;
    const factory = scopeFactory[scopeData.scope];

    await factory.onListMembershipUserGuard(dto);
    const memberships = await membershipUserDAL.findUsers({
      scopeData,
      filter: {
        limit: dto.data.limit,
        offset: dto.data.offset,
        username: dto.data.username,
        role: dto.data?.roles?.length
          ? {
              [SearchResourceOperators.$in]: dto.data.roles
            }
          : undefined
      }
    });
    return memberships;
  };

  const getMembershipByUserId = async (dto: TGetMembershipUserByUserIdDTO) => {
    const { scopeData, selector } = dto;
    const factory = scopeFactory[scopeData.scope];

    await factory.onGetMembershipUserByUserIdGuard(dto);
    const membership = await membershipUserDAL.getUserById({
      scopeData,
      userId: selector.userId
    });
    if (!membership) throw new NotFoundError({ message: `User membership not found` });

    return membership;
  };

  // It's a list of org members, so at project scope only org member read gates it, plus a check that the
  // project is in the org.
  const listAvailableUsers = async (dto: TListMembershipUserDTO) => {
    const { scopeData } = dto;

    if (scopeData.scope === AccessScope.Project) {
      await scopeFactory[AccessScope.Organization].onListMembershipUserGuard({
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
      await scopeFactory[scopeData.scope].onListMembershipUserGuard(dto);
    }

    const organizationDetails = await requestMemoize(requestMemoKeys.orgFindById(dto.scopeData.orgId), () =>
      orgDAL.findById(dto.scopeData.orgId)
    );

    const users = await membershipUserDAL.listAvailableUsers(scopeData, organizationDetails.rootOrgId);
    return { users };
  };

  return {
    createMembership,
    updateMembership,
    deleteMembership,
    listMemberships,
    getMembershipByUserId,
    listAvailableUsers
  };
};
