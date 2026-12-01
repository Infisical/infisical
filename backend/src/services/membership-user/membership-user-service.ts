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
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Meter, PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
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
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { ms } from "@app/lib/ms";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { invalidateFolderAccessCache } from "@app/services/folder-permission/folder-permission-fns";
import { lockAndAssertActiveOrgAccess } from "@app/services/org/org-access-fns";
import { TOrgInviteQuota } from "@app/services/org/org-invite-quota";

import { TAdditionalPrivilegeDALFactory } from "../additional-privilege/additional-privilege-dal";
import { TAuthTokenServiceFactory } from "../auth-token/auth-token-service";
import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
import { lockMembershipsById } from "../membership/membership-dal";
import {
  assertProductWillRetainAdmin,
  assertSecretsTemporaryAccessAllowed,
  customRolesNeedRbacPlan,
  findAgentVaultRoleChange,
  findProjectKeepingBundleRoles,
  lockAgentVaultRoleChange,
  replaceMembershipRoles,
  withAgentVaultMemberAlias
} from "../membership/membership-fns";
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
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "insertMany" | "delete" | "find">;
  orgDAL: Pick<
    TOrgDALFactory,
    | "findById"
    | "transaction"
    | "find"
    | "findActorsWithActiveOrgAccess"
    | "findActorsWithOrgAccess"
    | "lockActorsForOrgAccess"
  >;
  roleDAL: Pick<TRoleDALFactory, "find" | "findById">;
  userDAL: TUserDALFactory;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  userAliasDAL: TUserAliasDALFactory;
  smtpService: TSmtpService;
  tokenService: TAuthTokenServiceFactory;
  userGroupMembershipDAL: TUserGroupMembershipDALFactory;
  projectDAL: TProjectDALFactory;
  additionalPrivilegeDAL: TAdditionalPrivilegeDALFactory;
  projectAccessRequestDAL: TProjectAccessRequestDALFactory;
  applicationMembershipCleanupService: Pick<
    TApplicationMembershipCleanupServiceFactory,
    "cleanupActorApplicationMemberships"
  >;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "find">;
  oidcConfigDAL: Pick<TOidcConfigDALFactory, "findOne">;
  samlConfigDAL: Pick<TSamlConfigDALFactory, "findOne">;
  keyStore: Pick<TKeyStoreFactory, "incrementSeededWithExpiry">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  eventEmitter: TEventEmitter;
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
  projectPermissionService,
  secretsPermissionService,
  orgDAL,
  userAliasDAL,
  licenseService,
  usageMeteringService,
  smtpService,
  tokenService,
  userGroupMembershipDAL,
  projectDAL,
  additionalPrivilegeDAL,
  projectAccessRequestDAL,
  applicationMembershipCleanupService,
  projectAccessRevokeService,
  auditLogService,
  emailDomainDAL,
  oidcConfigDAL,
  samlConfigDAL,
  keyStore,
  alertChannelRecipientDAL,
  eventEmitter,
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
      projectPermissionService,
      secretsPermissionService,
      membershipUserDAL,
      projectDAL,
      smtpService,
      userDAL,
      projectAccessRequestDAL
    })
  };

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

  const createMembership = async (dto: TCreateMembershipUserDTO) => {
    const { scopeData, data } = dto;
    const factory = scopeFactory[scopeData.scope];
    data.roles = await withAgentVaultMemberAlias({ projectDAL, roleDAL }, scopeData, data.roles);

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

    await assertSecretsTemporaryAccessAllowed({
      licenseService,
      projectDAL,
      scope: scopeData.scope,
      projectId: scopeData.scope === AccessScope.Project ? scopeData.projectId : undefined,
      orgId: scopeData.orgId,
      roles: rolesToUse
    });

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
      if (!plan?.has(PlanFeature.Rbac) && (await customRolesNeedRbacPlan(projectDAL, scopeData)))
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

      if (scopeData.scope === AccessScope.Project) {
        await lockAndAssertActiveOrgAccess(
          { orgDAL, orgId: scopeData.orgId, userIds: members.map((user) => user.id) },
          tx
        );
      }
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

    // Adding a user to a project changes the secret-manager and PAM identity meters (a direct member).
    if (scopeData.scope === AccessScope.Project) {
      usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
      usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
      await invalidateFolderAccessCache(keyStore, scopeData.projectId);
    }
    return { memberships: membershipDoc, signUpTokens };
  };

  const updateMembership = async (dto: TUpdateMembershipUserDTO) => {
    const { scopeData, data } = dto;
    const factory = scopeFactory[scopeData.scope];
    const keepBundleRolesInProjectId = await findProjectKeepingBundleRoles(projectDAL, scopeData, data.roles);
    data.roles = await withAgentVaultMemberAlias({ projectDAL, roleDAL }, scopeData, data.roles);

    const checked = await factory.onUpdateMembershipUserGuard(dto);

    const customInputRoles = data.roles.filter((el) => factory.isCustomRole(el.role));
    const hasCustomRole = customInputRoles.length > 0;
    if (hasCustomRole) {
      const plan = await licenseService.getPlan(scopeData.orgId);
      if (!plan?.has(PlanFeature.Rbac) && (await customRolesNeedRbacPlan(projectDAL, scopeData)))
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

    await assertSecretsTemporaryAccessAllowed({
      licenseService,
      projectDAL,
      scope: scopeData.scope,
      projectId: scopeData.scope === AccessScope.Project ? scopeData.projectId : undefined,
      orgId: scopeData.orgId,
      roles: data.roles
    });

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

    const agentVaultChange = await findAgentVaultRoleChange(
      { projectDAL, projectPermissionService },
      { scopeData, actor: dto.actor }
    );
    const membershipDoc = await membershipUserDAL.transaction(async (tx) => {
      // Takes the lock replaceMembershipRoles needs to keep access bundle roles, which only Agent Vault projects have.
      await lockAgentVaultRoleChange(agentVaultChange, { membershipId: existingMembership.id, checked }, tx);
      if (!newRolesHavePermanentAdmin && scopeData.scope === AccessScope.Organization) {
        await assertWillRetainOrgAdmin({
          scopeOrgId: scopeData.orgId,
          excludeMembershipIds: [existingMembership.id],
          dal: membershipUserDAL,
          tx
        });
      }
      if (!newRolesHavePermanentAdmin && scopeData.scope === AccessScope.Project) {
        await assertProductWillRetainAdmin({
          project: await projectDAL.findById(scopeData.projectId, tx),
          excludeMembershipIds: [existingMembership.id],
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
      const insertedRoles = await replaceMembershipRoles(
        { membershipRoleDAL },
        { membershipId: doc.id, roleDocs, keepBundleRolesInProjectId },
        tx
      );
      return { ...doc, roles: insertedRoles };
    });

    return { membership: membershipDoc };
  };

  const deleteMembership = async (dto: TDeleteMembershipUserDTO, externalTx?: Knex) => {
    const { scopeData } = dto;
    const factory = scopeFactory[scopeData.scope];

    const checked = await factory.onDeleteMembershipUserGuard(dto);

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

    const agentVaultChange = await findAgentVaultRoleChange(
      { projectDAL, projectPermissionService },
      { scopeData: dto.scopeData, actor: dto.actor }
    );
    const performDelete = async (tx: Knex) => {
      if (dto.scopeData.scope === AccessScope.Organization) {
        // Org-scope last-admin guard runs inside deleteOrgMembershipsFn's transaction so the
        // advisory lock and count are race-safe with the delete itself.
        const [doc] = await deleteOrgMembershipsFn({
          orgMembershipIds: [existingMembership.id],
          orgId: dto.actor.org.id,
          orgDAL,
          userAliasDAL,
          usageMeteringService,
          userId: dto.actor.principal.id,
          membershipUserDAL,
          userGroupMembershipDAL,
          projectAccessRevokeService,
          auditLogService,
          eventEmitter
        });
        return doc;
      }

      if (dto.scopeData.scope === AccessScope.Project) {
        await lockAgentVaultRoleChange(agentVaultChange, { membershipId: existingMembership.id, checked }, tx);
        await assertProductWillRetainAdmin({
          project: await projectDAL.findById(dto.scopeData.projectId, tx),
          excludeMembershipIds: [existingMembership.id],
          tx
        });

        const [lockedMembership] = await lockMembershipsById([existingMembership.id], tx);
        if (lockedMembership) {
          await additionalPrivilegeDAL.delete(
            {
              actorUserId: dto.selector.userId,
              projectId: dto.scopeData.projectId
            },
            tx
          );
        }
      }

      await membershipRoleDAL.delete({ membershipId: existingMembership.id }, tx);
      const doc = await membershipUserDAL.deleteById(existingMembership.id, tx);

      if (dto.scopeData.scope === AccessScope.Project) {
        // After the membership delete: clearing Agent Vault personal values keeps them for anyone still a project admin.
        await applicationMembershipCleanupService.cleanupActorApplicationMemberships(
          {
            projectId: dto.scopeData.projectId,
            actorKind: ApplicationMemberKind.User,
            actorId: dto.selector.userId
          },
          tx
        );
        await alertChannelRecipientDAL.pruneOutOfScopeRecipients({ userIds: [dto.selector.userId] }, tx);
      }

      return doc;
    };

    const membershipDoc = externalTx
      ? await performDelete(externalTx)
      : await membershipUserDAL.transaction(performDelete);

    // Removing a user from a project drops a direct member; removing them from the org cascades their
    // project + group memberships. Either way the secret-manager and PAM identity meters change.
    usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    if (scopeData.scope === AccessScope.Project) {
      await invalidateFolderAccessCache(keyStore, scopeData.projectId);
    }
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
