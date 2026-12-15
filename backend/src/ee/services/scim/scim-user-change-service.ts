import { AccessScope, TableName, TOrganizations, TUsers } from "@app/db/schemas";
import { ScimEventType, type TScimService } from "@app/domains/domains";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { TSsoMethodDirectory } from "@app/domains/platform/user-federation/ce/module";
import {
  clearPersonalValuesInProjects,
  TClearPersonalValuesInProjectsDeps
} from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { reapDeletedGroupFolderGrants } from "@app/ee/services/group/group-folder-grant-fns";
import { TIdentityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import {
  terminatePamSessionsForUsers,
  terminatePamSessionsLosingGroupAccess
} from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, DatabaseError, ScimRequestError } from "@app/lib/errors";
import { unique } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { recordScimOperationMetric, ScimOperation } from "@app/lib/telemetry/metrics";
import { SsoProvider } from "@app/lib/types";
import { sanitizeEmail, validateEmail } from "@app/lib/validator/validate-email";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";
import { TAdditionalPrivilegeDALFactory } from "@app/services/additional-privilege/additional-privilege-dal";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { prepareDeletedGroupAlertRecipientCleanup } from "@app/services/alert/alert-recipient-cleanup-fns";
import { TMembershipGroupDALFactory } from "@app/services/membership-group/membership-group-dal";
import { TMembershipUserDALFactory } from "@app/services/membership-user/membership-user-dal";
import { assertWillRetainOrgAdmin } from "@app/services/membership-user/membership-user-fns";
import { TProjectAccessRevokeServiceFactory } from "@app/services/membership/project-access-revoke-service";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { deleteOrgMembershipsFn } from "@app/services/org/org-fns";
import { emitGroupRemoved, toOrgMembershipActors } from "@app/services/org/org-membership-events";
import { TUserAliasDALFactory } from "@app/services/user-alias/user-alias-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TEmailDomainDALFactory } from "../email-domain/email-domain-dal";
import { verifyEmailDomainOwnership as verifyEmailDomainOwnershipValidate } from "../email-domain/email-domain-fns";
import { applyScimPatch, buildScimUser, isScimActive } from "./scim-fns";
import { TScimUserChangeServiceFactory } from "./scim-types";

const verifyEmailDomainOwnership = async (args: {
  email: string;
  orgId: string;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "findOne">;
}) => {
  try {
    await verifyEmailDomainOwnershipValidate(args);
  } catch (error) {
    if (error instanceof BadRequestError) {
      throw new ScimRequestError({
        detail: error.message,
        status: 403
      });
    }
    throw error;
  }
};

type TScimUserChangeServiceFactoryDep = {
  userDAL: Pick<TUserDALFactory, "findById" | "findOne" | "transaction" | "updateById">;
  userAliasDAL: Pick<TUserAliasDALFactory, "delete" | "find" | "updateById">;
  orgDAL: Pick<TOrgDALFactory, "find" | "findById" | "findMembership" | "findOrgById" | "transaction">;
  membershipUserDAL: TMembershipUserDALFactory;
  groupDAL: Pick<TGroupDALFactory, "delete" | "findGroupActorsAndOrgs" | "findOne" | "transaction">;
  membershipGroupDAL: Pick<TMembershipGroupDALFactory, "find">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find" | "filterProjectsByIdentityMembership">;
  pamPermissionService: Pick<TPamPermissionService, "within">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find" | "filterProjectsByUserMembership">;
  usageMeteringService: TUsageMeteringService;
  additionalPrivilegeDAL: TAdditionalPrivilegeDALFactory;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  orgUserMembershipService: Pick<TOrgUserMembershipService, "within">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients" | "deleteByPrincipals">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "findLiveByOrgAndUserIds" | "update">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  eventBusService: Pick<TEventBusService, "publish">;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "findOne">;
  eventEmitter: TEventEmitter;
  agentVaultPersonalValueDAL: TClearPersonalValuesInProjectsDeps["agentVaultPersonalValueDAL"];
  scimService: Pick<TScimService, "recordEvent" | "within">;
  ssoMethodService: Pick<TSsoMethodDirectory, "findOrgAuthMethods">;
};

// The SCIM writes that still run here, on their legacy transactions (user update, replace and delete, group delete).
// Everything else in the SCIM protocol is User Federation's (domains/platform/user-federation/ee).
export const scimUserChangeServiceFactory = ({
  usageMeteringService,
  userDAL,
  userAliasDAL,
  orgDAL,
  groupDAL,
  userGroupMembershipDAL,
  membershipGroupDAL,
  identityGroupMembershipDAL,
  membershipUserDAL,
  pamPermissionService,
  additionalPrivilegeDAL,
  projectAccessRevokeService,
  orgUserMembershipService,
  auditLogService,
  alertChannelRecipientDAL,
  emailDomainDAL,
  pamSessionDAL,
  pamAccountDAL,
  gatewayConnectionService,
  eventBusService,
  eventEmitter,
  agentVaultPersonalValueDAL,
  scimService,
  ssoMethodService
}: TScimUserChangeServiceFactoryDep): TScimUserChangeServiceFactory => {
  const pamSessionDeps = {
    pamPermissionService,
    pamAccountDAL,
    pamSessionDAL,
    userDAL,
    gatewayConnectionService,
    eventBusService
  };

  /**
   * SCIM addresses people by the identifier the IdP asserts, but ours is users.username, which is
   * the mailbox, so someone renamed at the IdP arrives here as a write to a field we treat as
   * immutable. Refusing it leaves our copy stale and puts the provisioning job into a permanent
   * error state. Where the org enforces SSO it has already made the IdP authoritative for identity,
   * so the new address is taken; otherwise the mailbox is still ours and the refusal stands.
   *
   * Returns the address to write, or null when there is nothing to change.
   */
  const $resolveScimEmailChange = async ({
    org,
    user,
    assertedEmail
  }: {
    org: Pick<TOrganizations, "id" | "authEnforced">;
    user: Pick<TUsers, "id" | "email" | "username">;
    assertedEmail?: string | null;
  }): Promise<string | null> => {
    if (!assertedEmail) return null;

    const newEmail = sanitizeEmail(assertedEmail);
    if (newEmail === user.email || newEmail === user.username) return null;

    if (!org.authEnforced) {
      throw new ScimRequestError({
        detail:
          "Email cannot be changed. Enable SSO enforcement for this organization to let your identity provider manage member email addresses.",
        status: 400,
        mutability: "immutable"
      });
    }

    try {
      validateEmail(newEmail);
    } catch (err) {
      throw new ScimRequestError({
        detail: `'${assertedEmail}' is not a valid email address`,
        status: 400,
        scimType: "invalidValue",
        error: err
      });
    }

    try {
      await verifyEmailDomainOwnership({ email: newEmail, orgId: org.id, emailDomainDAL });
    } catch (err) {
      throw new ScimRequestError({
        detail: `'${newEmail}' is not on a verified email domain for this organization. Add and verify the domain in Infisical, then retry.`,
        status: 400,
        scimType: "invalidValue",
        error: err
      });
    }

    const conflictingUser = await userDAL.findOne({ username: newEmail });
    if (conflictingUser && conflictingUser.id !== user.id) {
      throw new ScimRequestError({
        detail: `An Infisical account already exists for '${newEmail}'. Remove or merge that account before changing this user's email.`,
        status: 409,
        scimType: "uniqueness"
      });
    }

    return newEmail;
  };

  /**
   * The conflict check above is a read, not a lock, so a concurrent login or invite can take the
   * address first. Report that as the conflict it is instead of a 500 carrying a constraint name.
   * Only where a rename was actually attempted: the transaction writes other rows too, and calling
   * an unrelated unique violation an email conflict would send the IdP chasing the wrong address.
   */
  const $toScimEmailConflictError = (err: unknown, newEmail: string | null) => {
    if (
      newEmail &&
      err instanceof DatabaseError &&
      (err.error as { code?: string })?.code === DatabaseErrorCode.UniqueViolation
    ) {
      return new ScimRequestError({
        detail: `An Infisical account already exists for '${newEmail}'. Remove or merge that account before changing this user's email.`,
        status: 409,
        scimType: "uniqueness",
        error: err
      });
    }
    return err;
  };

  // partial
  const updateScimUser: TScimUserChangeServiceFactory["updateScimUser"] = async ({
    orgMembershipId,
    orgId,
    operations
  }) => {
    const org = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));
    const authMethod = (await ssoMethodService.findOrgAuthMethods([orgId])).get(orgId);
    if (authMethod !== SsoProvider.Saml && authMethod !== SsoProvider.Oidc) {
      throw new ScimRequestError({
        detail: "Neither SAML or OIDC SSO is configured",
        status: 400
      });
    }

    const membership = await membershipUserDAL
      .findOne({
        [`${TableName.Membership}.id` as "id"]: orgMembershipId,
        [`${TableName.Membership}.scopeOrgId` as "scopeOrgId"]: orgId,
        [`${TableName.Membership}.scope` as "scope"]: AccessScope.Organization
      })
      .catch(() => {
        throw new ScimRequestError({
          detail: "User not found",
          status: 404
        });
      });

    if (!membership || !membership.actorUserId)
      throw new ScimRequestError({
        detail: "User not found",
        status: 404
      });

    if (!org.scimEnabled)
      throw new ScimRequestError({
        detail: "SCIM is disabled for the organization",
        status: 403
      });

    const userAliases = await userAliasDAL.find({
      userId: membership.actorUserId,
      orgId,
      aliasType: authMethod === SsoProvider.Oidc ? UserAliasType.OIDC : UserAliasType.SAML
    });
    const userAliasesIds = userAliases.map((el) => el.id);
    if (!userAliasesIds.length)
      throw new ScimRequestError({
        detail: "User alias not found",
        status: 404
      });

    const user = await userDAL.findOne({ id: membership.actorUserId });
    if (!user)
      throw new ScimRequestError({
        detail: "User not found",
        status: 404
      });

    const scimUser = buildScimUser({
      orgMembershipId: membership.id,
      email: user.email,
      lastName: user.lastName,
      firstName: user.firstName,
      active: membership.isActive,
      username: userAliases?.[0]?.externalId ?? user.username,
      createdAt: membership.createdAt,
      updatedAt: membership.updatedAt
    });
    applyScimPatch(scimUser, operations);

    const newEmail = await $resolveScimEmailChange({
      org,
      user,
      assertedEmail: (scimUser.emails?.find((email) => email.primary) ?? scimUser.emails?.[0])?.value
    });

    await verifyEmailDomainOwnership({
      email: user.username,
      orgId,
      emailDomainDAL
    });

    let sendPamCancellations = () => {};

    try {
      await userDAL.transaction(async (tx) => {
        if (membership.isActive && !isScimActive(scimUser.active)) {
          await assertWillRetainOrgAdmin({
            scopeOrgId: orgId,
            excludeMembershipIds: [membership.id],
            dal: membershipUserDAL,
            tx
          });
        }

        await membershipUserDAL.updateById(
          membership.id,
          {
            isActive: scimUser.active
          },
          tx
        );

        if (!scimUser.active) {
          const childOrgs = await orgDAL.find({ rootOrgId: orgId }, { tx });
          sendPamCancellations = await terminatePamSessionsForUsers({
            orgIds: [orgId, ...childOrgs.map((el) => el.id)],
            userIds: [membership.actorUserId as string],
            pamSessionDAL,
            gatewayConnectionService,
            eventBusService,
            tx
          });
        }
        await userDAL.updateById(
          membership.actorUserId as string,
          {
            firstName: scimUser.name.givenName,
            lastName: scimUser.name.familyName,
            ...(newEmail ? { email: newEmail, username: newEmail, isEmailVerified: false } : {})
          },
          tx
        );

        // The old address stays on the alias: it is what past assertions carried, and dropping it
        // would make a login in flight from before the rename look stale.
        if (newEmail) {
          await Promise.all(
            userAliases.map((alias) =>
              userAliasDAL.updateById(alias.id, { emails: unique([...(alias.emails ?? []), newEmail]) }, tx)
            )
          );
        }

        await scimService.within(sealKnexTransaction(tx)).recordEvent({
          orgId,
          eventType: ScimEventType.UPDATE_USER,
          event: {
            firstName: scimUser.name.givenName,
            email: scimUser.userName,
            lastName: scimUser.name.familyName,
            active: scimUser.active,
            ...(newEmail ? { previousEmail: user.username, newEmail } : {})
          }
        });
      });
    } catch (err) {
      throw $toScimEmailConflictError(err, newEmail);
    }

    sendPamCancellations();

    // Answer with what was stored: the patch can add values this resource does not keep (a
    // second email, a new userName), and echoing those would tell the IdP they were saved.
    return buildScimUser({
      orgMembershipId: membership.id,
      username: userAliases?.[0]?.externalId ?? user.username,
      email: newEmail ?? user.email,
      firstName: scimUser.name.givenName,
      lastName: scimUser.name.familyName,
      active: scimUser.active,
      createdAt: membership.createdAt,
      updatedAt: new Date()
    });
  };

  const replaceScimUser: TScimUserChangeServiceFactory["replaceScimUser"] = async ({
    orgMembershipId,
    active,
    orgId,
    lastName,
    firstName,
    email: unsanitizedEmail,
    externalId
  }) => {
    const org = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));
    const authMethod = (await ssoMethodService.findOrgAuthMethods([orgId])).get(orgId);
    if (authMethod !== SsoProvider.Saml && authMethod !== SsoProvider.Oidc) {
      throw new ScimRequestError({
        detail: "Neither SAML or OIDC SSO is configured",
        status: 400
      });
    }

    const email = unsanitizedEmail?.toLowerCase();
    const [membership] = await orgDAL
      .findMembership({
        [`${TableName.Membership}.id` as "id"]: orgMembershipId,
        [`${TableName.Membership}.scopeOrgId` as "scopeOrgId"]: orgId,
        [`${TableName.Membership}.scope` as "scope"]: AccessScope.Organization
      })
      .catch(() => {
        throw new ScimRequestError({
          detail: "User not found",
          status: 404
        });
      });

    if (!membership || !membership.actorUserId)
      throw new ScimRequestError({
        detail: "User not found",
        status: 404
      });

    if (!membership.scimEnabled)
      throw new ScimRequestError({
        detail: "SCIM is disabled for the organization",
        status: 403
      });

    const aliasType = authMethod === SsoProvider.Oidc ? UserAliasType.OIDC : UserAliasType.SAML;

    const userAliases = await userAliasDAL.find({
      userId: membership.actorUserId,
      orgId,
      aliasType
    });
    if (!userAliases.length)
      throw new ScimRequestError({
        detail: "User alias not found",
        status: 404
      });

    const user = await userDAL.findOne({ id: membership.actorUserId });

    const newEmail = await $resolveScimEmailChange({ org, user, assertedEmail: email });

    await verifyEmailDomainOwnership({
      email: user.username,
      orgId,
      emailDomainDAL
    });

    let sendPamCancellations = () => {};

    try {
      await userDAL.transaction(async (tx) => {
        if (membership.isActive && !active) {
          await assertWillRetainOrgAdmin({
            scopeOrgId: orgId,
            excludeMembershipIds: [membership.id],
            dal: membershipUserDAL,
            tx
          });
        }

        await membershipUserDAL.updateById(
          membership.id,
          {
            isActive: active
          },
          tx
        );

        if (!active) {
          const childOrgs = await orgDAL.find({ rootOrgId: orgId }, { tx });
          sendPamCancellations = await terminatePamSessionsForUsers({
            orgIds: [orgId, ...childOrgs.map((el) => el.id)],
            userIds: [membership.actorUserId as string],
            pamSessionDAL,
            gatewayConnectionService,
            eventBusService,
            tx
          });
        }
        await userDAL.updateById(
          membership.actorUserId!,
          {
            firstName,
            lastName,
            ...(newEmail ? { email: newEmail, username: newEmail, isEmailVerified: false } : {})
          },
          tx
        );

        // Update externalId on existing alias if provided and changed. The old address stays on the
        // alias: it is what past assertions carried, and dropping it would make a login in flight
        // from before the rename look stale.
        await Promise.all(
          userAliases.map((alias) =>
            userAliasDAL.updateById(
              alias.id,
              {
                externalId,
                ...(externalId !== alias.externalId ? { isEmailVerified: false } : {}),
                ...(newEmail ? { emails: unique([...(alias.emails ?? []), newEmail]) } : {})
              },
              tx
            )
          )
        );

        await scimService.within(sealKnexTransaction(tx)).recordEvent({
          orgId,
          eventType: ScimEventType.REPLACE_USER,
          event: {
            username: externalId,
            firstName,
            email: email?.toLowerCase(),
            lastName,
            active,
            ...(newEmail ? { previousEmail: user.username, newEmail } : {}),
            ...(userAliases[0].externalId !== externalId ? { previousUserName: userAliases[0].externalId } : {})
          }
        });
      });
    } catch (err) {
      throw $toScimEmailConflictError(err, newEmail);
    }

    sendPamCancellations();

    return buildScimUser({
      orgMembershipId: membership.id,
      username: externalId || user.username,
      email: newEmail ?? user.email,
      firstName: firstName || user.firstName,
      lastName: lastName || user.lastName,
      active,
      createdAt: membership.createdAt,
      updatedAt: membership.updatedAt
    });
  };

  const deleteScimUser: TScimUserChangeServiceFactory["deleteScimUser"] = async ({ orgMembershipId, orgId }) => {
    const [membership] = isUuidV4(orgMembershipId)
      ? await orgDAL.findMembership({
          [`${TableName.Membership}.id` as "id"]: orgMembershipId,
          [`${TableName.Membership}.scopeOrgId` as "scopeOrgId"]: orgId,
          [`${TableName.Membership}.scope` as "scope"]: AccessScope.Organization
        })
      : [];

    if (!membership) {
      await scimService.recordEvent({
        orgId,
        eventType: ScimEventType.DELETE_USER,
        event: {
          deleted: false,
          orgMembershipId,
          detail: "No matching organization membership; nothing was deleted"
        }
      });

      return {};
    }

    if (!membership.scimEnabled) {
      throw new ScimRequestError({
        detail: "SCIM is disabled for the organization",
        status: 403
      });
    }

    await deleteOrgMembershipsFn({
      orgMembershipIds: [membership.id],
      orgId: membership.scopeOrgId,
      orgDAL,
      orgUserMembershipService,
      userAliasDAL,
      usageMeteringService,
      projectAccessRevokeService,
      auditLogService
    });

    // Deprovisioning cascades the user's project + group memberships, changing the identity meters.
    usageMeteringService.emit(membership.scopeOrgId, Meter.SecretIdentities);
    usageMeteringService.emit(membership.scopeOrgId, Meter.PamIdentities);

    await scimService.recordEvent({
      orgId,
      eventType: ScimEventType.DELETE_USER,
      event: {
        deleted: true,
        firstName: membership.firstName,
        email: membership.email,
        lastName: membership.lastName,
        active: membership.isActive
      }
    });

    return {}; // intentionally return empty object upon success
  };

  // SCIM can delete a group that's still linked into sub-orgs, so read its orgs and members before the
  // cascade drops the links.
  const deleteScimGroup: TScimUserChangeServiceFactory["deleteScimGroup"] = async ({ groupId, orgId }) => {
    const org = await requestMemoize(requestMemoKeys.orgFindById(orgId), () => orgDAL.findById(orgId));
    if (!org) {
      throw new ScimRequestError({
        detail: "Organization Not Found",
        status: 404
      });
    }

    if (!org.scimEnabled)
      throw new ScimRequestError({
        detail: "SCIM is disabled for the organization",
        status: 403
      });

    let sendPamCancellations = () => {};

    const [group] = await groupDAL.transaction(async (tx) => {
      if (!isUuidV4(groupId)) return [];
      if (!(await groupDAL.findOne({ id: groupId, orgId }, tx))) return [];

      const finalizeAlertRecipients = await prepareDeletedGroupAlertRecipientCleanup(
        { userGroupMembershipDAL, alertChannelRecipientDAL },
        groupId,
        tx
      );

      await reapDeletedGroupFolderGrants(
        { userGroupMembershipDAL, identityGroupMembershipDAL, membershipGroupDAL, additionalPrivilegeDAL },
        groupId,
        tx
      );
      const { orgIds, userIds, identityIds } = await groupDAL.findGroupActorsAndOrgs(groupId, tx);
      const groupProjectIds = (
        await membershipGroupDAL.find({ scope: AccessScope.Project, actorGroupId: groupId }, { tx })
      ).map((membership) => membership.scopeProjectId as string);
      await emitGroupRemoved(
        eventEmitter,
        { groupId, orgIds, members: toOrgMembershipActors({ userIds, identityIds }) },
        tx
      );

      const deleted = await groupDAL.delete({ id: groupId, orgId }, tx);
      if (!deleted.length) return deleted;

      await finalizeAlertRecipients();

      // After the delete has cascaded to the group's grants and member rows, so the clear keeps only the values of
      // members who still hold the bundle another way.
      await clearPersonalValuesInProjects(
        { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
        { projectIds: [...new Set(groupProjectIds)], userIds, identityIds },
        tx
      );

      sendPamCancellations = await terminatePamSessionsLosingGroupAccess({
        userIds,
        identityIds,
        ...pamSessionDeps,
        tx
      });

      return deleted;
    });

    sendPamCancellations();

    if (!group) {
      await scimService.recordEvent({
        orgId,
        eventType: ScimEventType.DELETE_GROUP,
        event: {
          deleted: false,
          groupId,
          detail: "No matching group; nothing was deleted"
        }
      });

      return {};
    }

    await scimService.recordEvent({
      orgId,
      eventType: ScimEventType.DELETE_GROUP,
      event: {
        deleted: true,
        groupName: group.name
      }
    });

    return {};
  };

  const withScimMetric =
    <TArgs extends [{ orgId?: string }, ...unknown[]], TReturn>(
      operation: ScimOperation,
      fn: (...args: TArgs) => Promise<TReturn>
    ) =>
    async (...args: TArgs): Promise<TReturn> => {
      const startTime = performance.now();
      const orgId = args[0]?.orgId;
      try {
        const result = await fn(...args);
        recordScimOperationMetric({ startTime, operation, outcome: "success", orgId });
        return result;
      } catch (error) {
        recordScimOperationMetric({ startTime, operation, outcome: "failure", orgId, error });
        throw error;
      }
    };

  return {
    updateScimUser: withScimMetric(ScimOperation.UpdateUser, updateScimUser),
    replaceScimUser: withScimMetric(ScimOperation.ReplaceUser, replaceScimUser),
    deleteScimUser: withScimMetric(ScimOperation.DeleteUser, deleteScimUser),
    deleteScimGroup: withScimMetric(ScimOperation.DeleteGroup, deleteScimGroup)
  };
};
