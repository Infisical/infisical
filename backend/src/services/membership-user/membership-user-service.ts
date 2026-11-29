import { Knex } from "knex";

import {
  AccessScope,
  OrgMembershipRole,
  OrgMembershipStatus,
  ProjectMembershipRole,
  TemporaryPermissionMode,
  TMembershipRolesInsert,
  TUsers
} from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { ActorRef, TMembershipRecord, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Meter, PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { ProjectMemberKind, TProjectMembershipService } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TEmailDomainDALFactory } from "@app/ee/services/email-domain/email-domain-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { TOidcConfigDALFactory } from "@app/ee/services/oidc/oidc-config-dal";
import { TSamlConfigDALFactory } from "@app/ee/services/saml-config/saml-config-dal";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { groupBy, unique } from "@app/lib/fn";
import { ms } from "@app/lib/ms";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { invalidateFolderAccessCache } from "@app/services/folder-permission/folder-permission-fns";
import { TOrgInviteQuota } from "@app/services/org/org-invite-quota";

import { TAuthTokenServiceFactory } from "../auth-token/auth-token-service";
import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
import { TMembershipRoleDALFactory } from "../membership/membership-role-dal";
import { TProjectAccessRevokeServiceFactory } from "../membership/project-access-revoke-service";
import { TOrgDALFactory } from "../org/org-dal";
import { deleteOrgMembershipsFn } from "../org/org-fns";
import { isCustomOrgRole } from "../org/org-role-fns";
import { ApplicationMemberKind } from "../pki-application/pki-application-types";
import { TProjectAccessRequestDALFactory } from "../project/project-access-request-dal";
import { TProjectDALFactory } from "../project/project-dal";
import { TRoleDALFactory } from "../role/role-dal";
import { TSmtpService } from "../smtp/smtp-service";
import { TUserAliasDALFactory } from "../user-alias/user-alias-dal";
import { resolveUsersBySsoExternalId } from "../user-alias/user-alias-fns";
import { TUserDALFactory } from "../user/user-dal";
import { TMembershipUserDALFactory } from "./membership-user-dal";
import { assertWillRetainOrgAdmin } from "./membership-user-fns";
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
  instanceConfigService: TInstanceConfigService;
  membershipUserDAL: TMembershipUserDALFactory;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "insertMany" | "delete">;
  orgDAL: Pick<
    TOrgDALFactory,
    | "findById"
    | "transaction"
    | "find"
    | "findActorsWithActiveOrgAccess"
    | "findActorsWithOrgAccess"
    | "lockActorsForOrgAccess"
  >;
  roleDAL: Pick<TRoleDALFactory, "find">;
  userDAL: TUserDALFactory;
  orgPermissionService: TOrgPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  userAliasDAL: TUserAliasDALFactory;
  smtpService: TSmtpService;
  tokenService: TAuthTokenServiceFactory;
  userGroupMembershipDAL: TUserGroupMembershipDALFactory;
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
  emailDomainDAL: Pick<TEmailDomainDALFactory, "find">;
  oidcConfigDAL: Pick<TOidcConfigDALFactory, "findOne">;
  samlConfigDAL: Pick<TSamlConfigDALFactory, "findOne">;
  keyStore: Pick<TKeyStoreFactory, "incrementSeededWithExpiry">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  orgInviteQuota: Pick<TOrgInviteQuota, "admit" | "getSeatPlan" | "assertSeatsForInvites">;
};

export type TMembershipUserServiceFactory = ReturnType<typeof membershipUserServiceFactory>;

export const membershipUserServiceFactory = ({
  instanceConfigService,
  membershipUserDAL,
  roleDAL,
  membershipRoleDAL,
  userDAL,
  orgPermissionService,
  secretsPermissionService,
  orgDAL,
  userAliasDAL,
  licenseService,
  usageMeteringService,
  smtpService,
  tokenService,
  userGroupMembershipDAL,
  projectDAL,
  projectAccessRequestDAL,
  applicationMembershipCleanupService,
  projectAccessRevokeService,
  membershipService,
  projectMembershipService,
  auditLogService,
  emailDomainDAL,
  oidcConfigDAL,
  samlConfigDAL,
  keyStore,
  alertChannelRecipientDAL,
  orgInviteQuota
}: TMembershipUserServiceFactoryDep) => {
  const scopeFactory = {
    [AccessScope.Organization]: newOrgMembershipUserFactory({
      orgPermissionService,
      licenseService,
      instanceConfigService,
      smtpService,
      orgDAL,
      tokenService,
      userDAL,
      userGroupMembershipDAL,
      membershipUserDAL,
      emailDomainDAL,
      oidcConfigDAL,
      samlConfigDAL,
      orgInviteQuota
    }),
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
      const { resolved, ambiguousIdentifiers } = await resolveUsersBySsoExternalId({
        identifiers: unmatched,
        orgId,
        rootOrgId,
        userAliasDAL,
        userDAL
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

  const $createInvitedUsers = async (newUserEmails: string[], tx: Knex) => {
    const users: TUsers[] = [];
    for await (const inviteeEmail of newUserEmails) {
      let inviteeUser = await userDAL.findOne({ username: inviteeEmail }, tx);
      // if the user doesn't exist we create the user with the email
      if (!inviteeUser) {
        inviteeUser = await userDAL.create(
          {
            isAccepted: false,
            email: inviteeEmail,
            username: inviteeEmail,
            authMethods: [AuthMethod.EMAIL],
            isGhost: false
          },
          tx
        );
      }

      users.push(inviteeUser);
      const existingEncryptionKey = await userDAL.findUserEncKeyByUserId(inviteeUser.id, tx);

      // when user is missing the encrytion keys
      // this could happen either if user doesn't exist or user didn't find step 3 of generating the encryption keys of srp
      // So what we do is we generate a random secure password and then encrypt it with a random pub-private key
      // Then when user sign in (as login is not possible as isAccepted is false) we rencrypt the private key with the user password
      if (!inviteeUser.isAccepted && !existingEncryptionKey) {
        await userDAL.createUserEncryption(
          {
            userId: inviteeUser.id,
            encryptionVersion: 2
          },
          tx
        );
      }
    }
    return users;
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

    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId
    });
    const addition = await projectMembershipService.authorizeAdd({
      actor: dto.actor,
      permission,
      projectId,
      kind: ProjectMemberKind.User,
      roles: data.roles,
      beforeRoleRules: () => $assertUsersInOrg(dto.actor.org.id, newExistingUsers, newUserEmails),
      checkTargets: async () => newExistingUsers.map((user) => ({ userEmail: user.email ?? undefined }))
    });

    const added = await membershipUserDAL.transaction((tx) =>
      projectMembershipService.within(sealKnexTransaction(tx)).addMembers({
        addition,
        actors: newExistingUsers.map((user) => ActorRef.user(user.id)),
        ifAlreadyMember: "skip"
      })
    );
    const addedUserIds = new Set(added.map((membership) => membership.actorRef.id));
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

    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId
    });
    const change = await projectMembershipService.authorizeUpdate({
      actor: dto.actor,
      permission,
      projectId,
      kind: ProjectMemberKind.User,
      member: ActorRef.user(dto.selector.userId),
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

    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId
    });
    const removal = await projectMembershipService.authorizeRemoval({
      actor: dto.actor,
      permission,
      projectId,
      kind: ProjectMemberKind.User,
      member: ActorRef.user(userId),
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

  const createMembership = async (dto: TCreateMembershipUserDTO) => {
    if (dto.scopeData.scope === AccessScope.Project) return $createProjectMembership(dto);
    const { scopeData, data } = dto;
    const factory = orgFactory;

    const orgDetails = await requestMemoize(requestMemoKeys.orgFindById(dto.actor.org.id), () =>
      orgDAL.findById(dto.actor.org.id)
    );

    // If roles array is empty and scope is Organization, use org's default role
    let rolesToUse = data.roles;
    if (data.roles.length === 0 && scopeData.scope === AccessScope.Organization) {
      const defaultMembershipRole = orgDetails.defaultMembershipRole || OrgMembershipRole.NoAccess;

      let defaultRole: string;
      if (isCustomOrgRole(defaultMembershipRole)) {
        const customRoles = await roleDAL.find({
          id: defaultMembershipRole,
          orgId: dto.actor.org.id
        });
        if (customRoles.length === 0) {
          throw new NotFoundError({ message: "Default custom role not found" });
        }
        defaultRole = customRoles[0].slug;
      } else {
        defaultRole = defaultMembershipRole;
      }

      rolesToUse = [{ isTemporary: false, role: defaultRole }];
      // Expose resolved roles to onCreateMembershipUserGuard's boundary check
      data.roles = rolesToUse;
    }

    const hasNoPermanentRole = rolesToUse.every((el) => el.isTemporary);
    if (hasNoPermanentRole) {
      throw new BadRequestError({
        message: "User must have at least one permanent role"
      });
    }
    const isInvalidTemporaryRole = rolesToUse.some((el) => {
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

    const isEmailInvalid = isDisposableEmail(data.usernames);
    if (isEmailInvalid) {
      throw new BadRequestError({
        message: "Disposable emails are not allowed"
      });
    }
    const scopeDatabaseFields = factory.getScopeDatabaseFields(dto.scopeData);
    const sanitizedEmails = dto.data.usernames.map((el) => sanitizeEmail(el));
    const { existingUsers: users, newUserEmails } = await $resolveUsers(
      sanitizedEmails,
      dto.actor.org.id,
      orgDetails.rootOrgId
    );
    const existingMemberships = await membershipUserDAL.find({
      scope: scopeData.scope,
      ...scopeDatabaseFields,
      $in: {
        actorUserId: users.map((el) => el.id)
      }
    });
    const existingUserIds = new Set(existingMemberships.map((el) => el.actorUserId as string));
    if (scopeData.scope === AccessScope.Organization && data.skipUsersWithOrgAccess) {
      const withOrgAccess = await orgDAL.findActorsWithActiveOrgAccess({
        orgId: scopeData.orgId,
        userIds: users.map((el) => el.id),
        identityIds: []
      });
      withOrgAccess.userIds.forEach((userId) => existingUserIds.add(userId));
    }

    if (!newUserEmails.length && users.every((user) => existingUserIds.has(user.id))) return { memberships: [] };
    const isSubOrganization = Boolean(orgDetails.rootOrgId);

    const isEmailLoginEnabled = (await instanceConfigService.getLoginPolicy()).allows(LoginMethod.EMAIL);

    const newExistingUsers = users.filter((user) => !existingUserIds.has(user.id));
    await factory.onCreateMembershipUserGuard(dto, newExistingUsers, newUserEmails);
    const toMembership = (user: { id: string; email?: string | null }) => {
      let status: OrgMembershipStatus | undefined;
      if (scopeData.scope === AccessScope.Organization) {
        if (isSubOrganization || !isEmailLoginEnabled) {
          status = OrgMembershipStatus.Accepted;
        } else {
          status = OrgMembershipStatus.Invited;
        }
      }

      return {
        scope: scopeData.scope,
        ...scopeDatabaseFields,
        actorUserId: user.id,
        status,
        inviteEmail: status === OrgMembershipStatus.Invited ? user.email : undefined
      };
    };

    const customInputRoles = rolesToUse.filter((el) => factory.isCustomRole(el.role));
    const hasCustomRole = customInputRoles.length > 0;
    if (hasCustomRole) {
      const plan = await licenseService.getPlan(scopeData.orgId);
      if (!plan?.has(PlanFeature.Rbac))
        throw new BadRequestError({
          message:
            "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role."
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

    const reservation = await factory.onCreateMembershipReserve?.(dto, newExistingUsers.length + newUserEmails.length);
    const createMemberships = membershipUserDAL.transaction(async (tx) => {
      await reservation?.checkInTransaction(tx);
      const candidates = unique(
        [...newExistingUsers, ...(await $createInvitedUsers(newUserEmails, tx))],
        (user) => user.id
      );

      const alreadyMemberIds = new Set(
        (
          await membershipUserDAL.find(
            {
              scope: scopeData.scope,
              ...scopeDatabaseFields,
              $in: { actorUserId: candidates.map((user) => user.id) }
            },
            { tx }
          )
        ).map((el) => el.actorUserId as string)
      );
      const members = candidates.filter((user) => !alreadyMemberIds.has(user.id));
      const dropped = newExistingUsers.length + newUserEmails.length - members.length;
      if (!members.length) return { docs: [], members, dropped };

      const docs = await membershipUserDAL.insertMany(members.map(toMembership), tx);

      const roleDocs: TMembershipRolesInsert[] = [];
      docs.forEach((membership) => {
        rolesToUse.forEach((membershipRole) => {
          const isCustomRole = Boolean(customRolesGroupBySlug?.[membershipRole.role]?.[0]);
          if (membershipRole.isTemporary) {
            const relativeTimeInMs = membershipRole.temporaryRange ? ms(membershipRole.temporaryRange) : null;
            roleDocs.push({
              membershipId: membership.id,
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
              membershipId: membership.id,
              role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
              customRoleId: customRolesGroupBySlug[membershipRole.role]
                ? customRolesGroupBySlug[membershipRole.role][0].id
                : null
            });
          }
        });
      });
      await membershipRoleDAL.insertMany(roleDocs, tx);
      return { docs, members, dropped };
    });
    const {
      docs: membershipDoc,
      members: newMembershipUsers,
      dropped
    } = await createMemberships.catch(async (error: unknown) => {
      await reservation?.release();
      throw error;
    });
    if (dropped) await reservation?.release(dropped);

    const { signUpTokens } = await factory.onCreateMembershipComplete(dto, newMembershipUsers);

    return { memberships: membershipDoc, signUpTokens };
  };

  const updateMembership = async (dto: TUpdateMembershipUserDTO) => {
    if (dto.scopeData.scope === AccessScope.Project) return $updateProjectMembership(dto);
    const { scopeData, data } = dto;
    const factory = orgFactory;

    await factory.onUpdateMembershipUserGuard(dto);

    const customInputRoles = data.roles.filter((el) => factory.isCustomRole(el.role));
    const hasCustomRole = customInputRoles.length > 0;
    if (hasCustomRole) {
      const plan = await licenseService.getPlan(scopeData.orgId);
      if (!plan?.has(PlanFeature.Rbac))
        throw new BadRequestError({
          message:
            "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role."
        });
    }

    const hasNoPermanentRole = data.roles.every((el) => el.isTemporary);
    if (hasNoPermanentRole) {
      throw new BadRequestError({
        message: "User must have at least one permanent role"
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

    const newIsActive = typeof data.isActive === "undefined" ? existingMembership.isActive : data.isActive;
    const newRolesHavePermanentAdmin =
      newIsActive && data.roles.some((r) => r.role === OrgMembershipRole.Admin && !r.isTemporary);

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

    const membershipDoc = await membershipUserDAL.transaction(async (tx) => {
      if (!newRolesHavePermanentAdmin && scopeData.scope === AccessScope.Organization) {
        await assertWillRetainOrgAdmin({
          scopeOrgId: scopeData.orgId,
          excludeMembershipIds: [existingMembership.id],
          dal: membershipUserDAL,
          tx
        });
      }

      const doc =
        typeof data?.isActive === "undefined"
          ? existingMembership
          : await membershipUserDAL.updateById(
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
      const insertedRoles = await membershipRoleDAL.insertMany(roleDocs, tx);
      return { ...doc, roles: insertedRoles };
    });

    return { membership: membershipDoc };
  };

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
