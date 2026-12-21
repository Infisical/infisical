import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { TAlertRecipientService } from "@app/domains/platform/alerting/ce/module";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { RootKeyEncryptionStrategy, TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  Meter,
  PlanFeature,
  PlanLimit,
  TLicenseService,
  TUsageMeteringService
} from "@app/domains/platform/license/ce/module";
import { TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import type { TAccountDeletionService } from "@app/domains/platform/user-accounts/ce/module";
import { TInviteeAccountService, TOneTimeTokenService, TokenType } from "@app/domains/platform/user-accounts/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { OrgServiceActor } from "@app/lib/types";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";
import { SmtpTemplates, TSmtpService } from "@app/services/smtp/smtp-service";

import { TMembershipUserDALFactory } from "../membership-user/membership-user-dal";
import { TMembershipRoleDALFactory } from "../membership/membership-role-dal";
import { TProjectAccessRevokeServiceFactory } from "../membership/project-access-revoke-service";
import { TOrgDALFactory } from "../org/org-dal";
import { deleteOrgMembershipsFn } from "../org/org-fns";
import { TOrgServiceFactory } from "../org/org-service";
import { TUserAliasDALFactory } from "../user-alias/user-alias-dal";
import { TUserDALFactory } from "../user/user-dal";
import { deleteUsersInTransaction, emitUserDeletionMeters } from "../user/user-deletion-fns";
import { TCreateOrganizationDTO, TGetOrganizationsDTO } from "./super-admin-types";

type TSuperAdminServiceFactoryDep = {
  orgDAL: TOrgDALFactory;
  userDAL: TUserDALFactory;
  membershipUserDAL: TMembershipUserDALFactory;
  membershipRoleDAL: TMembershipRoleDALFactory;
  alertRecipientService: Pick<TAlertRecipientService, "within">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "findLiveByOrgAndUserIds" | "update">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  eventBusService: Pick<TEventBusService, "publish">;
  userAliasDAL: Pick<TUserAliasDALFactory, "delete">;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  orgUserMembershipService: Pick<TOrgUserMembershipService, "within">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  kmsRootKeyService: TKmsRootKeyService;
  orgService: Pick<TOrgServiceFactory, "createOrganization">;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  smtpService: Pick<TSmtpService, "sendMail">;
  oneTimeTokenService: Pick<TOneTimeTokenService, "issue">;
  inviteeAccountService: Pick<TInviteeAccountService, "within">;
  accountDeletionService: Pick<TAccountDeletionService, "authorizeAdminDeletion" | "within">;
};

export type TSuperAdminServiceFactory = ReturnType<typeof superAdminServiceFactory>;

export const superAdminServiceFactory = ({
  userDAL,
  orgDAL,
  userAliasDAL,
  orgService,
  kmsRootKeyService,
  licenseService,
  usageMeteringService,
  smtpService,
  oneTimeTokenService,
  membershipUserDAL,
  membershipRoleDAL,
  alertRecipientService,
  pamSessionDAL,
  gatewayConnectionService,
  eventBusService,
  projectAccessRevokeService,
  orgUserMembershipService,
  auditLogService,
  inviteeAccountService,
  accountDeletionService
}: TSuperAdminServiceFactoryDep) => {
  // Memberships must be captured before the delete wipes them.
  const emitUserDeletionMeterEvents = (orgMemberships: { scopeOrgId?: string | null }[]) =>
    emitUserDeletionMeters(usageMeteringService, [
      ...new Set(orgMemberships.map((m) => m.scopeOrgId).filter((id): id is string => Boolean(id)))
    ]);

  const deleteUser = async (userId: string) => {
    await accountDeletionService.authorizeAdminDeletion({ userId });

    const orgMemberships = await membershipUserDAL.find({
      scope: AccessScope.Organization,
      actorUserId: userId
    });

    let sendPamCancellations = () => {};

    const user = await userDAL.transaction(async (tx) => {
      const deletion = await deleteUsersInTransaction(
        { accountDeletionService, alertRecipientService, pamSessionDAL, gatewayConnectionService, eventBusService },
        { userIds: [userId], orgIds: orgMemberships.map((m) => m.scopeOrgId), tx }
      );
      sendPamCancellations = deletion.sendPamCancellations;
      return deletion.deletedUsers[0]?.toJSON();
    });

    sendPamCancellations();

    emitUserDeletionMeterEvents(orgMemberships);
    return user;
  };

  const deleteUsers = async (userIds: string[]) => {
    await accountDeletionService.authorizeAdminDeletion({ userIds });

    const orgMemberships = await membershipUserDAL.find({
      scope: AccessScope.Organization,
      $in: { actorUserId: userIds }
    });

    let sendPamCancellations = () => {};

    const users = await userDAL.transaction(async (tx) => {
      const deletion = await deleteUsersInTransaction(
        { accountDeletionService, alertRecipientService, pamSessionDAL, gatewayConnectionService, eventBusService },
        { userIds, orgIds: orgMemberships.map((m) => m.scopeOrgId), tx }
      );
      sendPamCancellations = deletion.sendPamCancellations;
      return deletion.deletedUsers.map((deletedUser) => deletedUser.toJSON());
    });

    sendPamCancellations();

    emitUserDeletionMeterEvents(orgMemberships);
    return users;
  };

  const getOrganizations = async ({ offset, limit, searchTerm }: TGetOrganizationsDTO) => {
    return orgDAL.findOrganizationsByFilter({
      offset,
      searchTerm,
      sortBy: "name",
      limit
    });
  };

  const createOrganization = async (
    { name, inviteAdminEmails: emails }: TCreateOrganizationDTO,
    actor: OrgServiceActor
  ) => {
    const appCfg = getConfig();

    const inviteAdminEmails = [...new Set(emails.map((el) => sanitizeEmail(el)))];

    if (!appCfg.isDevelopmentMode && appCfg.isCloud)
      throw new BadRequestError({ message: "This endpoint is not supported for cloud instances" });

    const serverAdmin = await userDAL.findById(actor.id);
    const instancePlan = licenseService.getInstanceEntitlements().plan();

    const isEmailInvalid = isDisposableEmail(inviteAdminEmails);
    if (isEmailInvalid) {
      throw new BadRequestError({
        message: "Disposable emails are not allowed",
        name: "InviteUser"
      });
    }

    const invalidEmailFormats = inviteAdminEmails.filter((email) => {
      try {
        validateEmail(email);
        return false;
      } catch {
        return true;
      }
    });
    if (invalidEmailFormats.length > 0) {
      throw new BadRequestError({
        message: `Invalid email formats: ${invalidEmailFormats.join(", ")}`,
        name: "InviteUser"
      });
    }

    if (instancePlan.isLimited(PlanLimit.Identities)) {
      const { identitiesUsed } = await licenseService.getSeatUsage(null);
      if (instancePlan.exceeds(PlanLimit.Identities, identitiesUsed)) {
        throw new BadRequestError({
          name: "InviteUser",
          message: "Failed to invite member due to member limit reached. Upgrade plan to invite more members."
        });
      }
    }

    const { organization, users: usersToEmail } = await orgDAL.transaction(async (tx) => {
      const org = await orgService.createOrganization({ orgName: name }, tx);

      const users = await inviteeAccountService.within(sealKnexTransaction(tx)).findOrCreateInvitees(inviteAdminEmails);
      for await (const inviteeUser of users) {
        await orgUserMembershipService.within(sealKnexTransaction(tx)).addMember({
          orgId: org.id,
          actor: Actor.user(inviteeUser.id),
          roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
          customRoleIds: new Map(),
          status: inviteeUser.isAccepted ? OrgMembershipStatus.Accepted : OrgMembershipStatus.Invited,
          inviteEmail: inviteeUser.username
        });
      }

      return { organization: org, users };
    });

    await usageMeteringService.syncSeats(organization.id);
    usageMeteringService.emit(organization.id, Meter.PamIdentities);

    await Promise.allSettled(
      usersToEmail.map(async (user) => {
        if (!user.email) return;

        if (user.isAccepted) {
          return smtpService.sendMail({
            template: SmtpTemplates.OrgAssignment,
            subjectLine: "You've been added to an Infisical organization",
            recipients: [user.email],
            substitutions: {
              inviterFirstName: serverAdmin?.firstName,
              inviterUsername: serverAdmin?.email,
              organizationName: organization.name,
              email: user.email,
              organizationId: organization.id,
              callback_url: `${appCfg.SITE_URL}/login?org_id=${organization.id}`
            }
          });
        }

        // new user, send regular invite

        const token = await oneTimeTokenService.issue({
          type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
          userId: user.id,
          orgId: organization.id
        });

        return smtpService.sendMail({
          template: SmtpTemplates.OrgInvite,
          subjectLine: "Infisical organization invitation",
          recipients: [user.email],
          substitutions: {
            inviterFirstName: serverAdmin?.firstName,
            inviterUsername: serverAdmin?.email,
            organizationName: organization.name,
            callback_url: `${appCfg.SITE_URL}/signupinvite?token=${token}&to=${encodeURIComponent(
              user.email
            )}&organization_id=${organization.id}`
          }
        });
      })
    );

    return organization;
  };

  const deleteOrganizationMembership = async (
    organizationId: string,
    membershipId: string,
    actorId: string,
    actorType: ActorType
  ) => {
    if (actorType === ActorType.USER) {
      const orgMembership = await membershipUserDAL.findOne({
        scope: AccessScope.Organization,
        id: membershipId,
        scopeOrgId: organizationId
      });
      if (!orgMembership) {
        throw new NotFoundError({ name: "Organization Membership", message: "Organization membership not found" });
      }

      if (orgMembership.actorUserId === actorId) {
        throw new BadRequestError({
          message: "You cannot remove yourself from the organization from the instance management panel."
        });
      }
    }

    const membershipRole = await membershipRoleDAL.findOne({ membershipId });
    if (!membershipRole) {
      throw new NotFoundError({ name: "Membership Role", message: "Membership role not found" });
    }
    const [organizationMembership] = await deleteOrgMembershipsFn({
      orgMembershipIds: [membershipId],
      orgId: organizationId,
      orgDAL,
      orgUserMembershipService,
      userAliasDAL,
      usageMeteringService,
      userId: actorType === ActorType.USER ? actorId : undefined,
      projectAccessRevokeService,
      auditLogService
    });

    usageMeteringService.emit(organizationId, Meter.SecretIdentities);
    usageMeteringService.emit(organizationId, Meter.PamIdentities);
    return { ...organizationMembership, role: membershipRole.role, orgId: organizationId };
  };

  const joinOrganization = async (orgId: string, actor: OrgServiceActor) => {
    const serverAdmin = await userDAL.findById(actor.id);

    if (!serverAdmin) {
      throw new NotFoundError({ message: "Could not find server admin user" });
    }

    const org = await requestMemoize(requestMemoKeys.orgFindById(orgId), () => orgDAL.findById(orgId));

    if (!org) {
      throw new NotFoundError({ message: `Could not organization with ID "${orgId}"` });
    }

    const existingOrgMembership = await membershipUserDAL.findOne({
      actorUserId: serverAdmin.id,
      scopeOrgId: org.id,
      scope: AccessScope.Organization
    });

    if (existingOrgMembership) {
      throw new BadRequestError({ message: `You are already a part of the organization with ID ${orgId}` });
    }

    const orgMembership = await orgDAL.transaction(async (tx) => {
      const { roles: _roles, ...membership } = await orgUserMembershipService
        .within(sealKnexTransaction(tx))
        .addMember({
          orgId: org.id,
          actor: Actor.user(serverAdmin.id),
          roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
          customRoleIds: new Map(),
          status: OrgMembershipStatus.Accepted
        });
      return { ...membership, role: OrgMembershipRole.Admin, orgId: org.id };
    });

    return orgMembership;
  };

  const updateRootEncryptionStrategy = async (strategy: RootKeyEncryptionStrategy) => {
    if (!licenseService.getInstanceEntitlements().plan().has(PlanFeature.Hsm)) {
      throw new BadRequestError({
        message: "Failed to update encryption strategy due to plan restriction. Upgrade to Infisical's Enterprise plan."
      });
    }

    const configuredStrategies = await kmsRootKeyService.listEncryptionStrategies();

    const foundStrategy = configuredStrategies.strategies.find((s) => s.strategy === strategy);

    if (!foundStrategy) {
      throw new BadRequestError({ message: "Invalid encryption strategy" });
    }

    if (foundStrategy.enabled) {
      throw new BadRequestError({ message: "The selected encryption strategy is already enabled" });
    }

    await kmsRootKeyService.updateEncryptionStrategy(strategy);
  };

  return {
    deleteUser,
    updateRootEncryptionStrategy,
    getOrganizations,
    deleteOrganizationMembership,
    deleteUsers,
    createOrganization,
    joinOrganization
  };
};
