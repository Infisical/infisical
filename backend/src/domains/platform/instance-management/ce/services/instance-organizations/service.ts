import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { Actor, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { Meter, PlanLimit, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import {
  TInviteeAccountService,
  TokenType,
  TOneTimeTokenService,
  TUserService,
  User
} from "@app/domains/platform/user-accounts/ce/module";

import { AdminOrganizationInvite } from "../../models/admin-organization-invite";
import { TInstanceManagementStores } from "../dependencies";

export type TInstanceOrganizationConfig = { isCloud: boolean; isDevelopmentMode: boolean; siteUrl?: string };

const adminRole = [{ role: OrgMembershipRole.Admin, isTemporary: false }];

// Organizations as the admin console manages them. Callers check that the actor is an instance admin. Creating an
// organization is still legacy code, so the legacy caller owns that transaction: it authorizes here, invites the
// admins through within(tx) after its own org create, then finishes after its commit.
export type TInstanceOrganizationService = {
  // Refuses on Infisical Cloud, where organizations are created by the people who own them, and when the instance
  // has no seat left.
  authorizeCreate(input: { inviteAdminEmails: string[] }): Promise<AdminOrganizationInvite>;
  within(tx: TTransaction): TInstanceOrganizationTransaction;
  // After the commit: counts the new seats and mails each admin. A mail that fails does not fail the create.
  finishCreate(input: {
    organization: { id: string; name: string };
    admins: User[];
    inviterUserId: string;
  }): Promise<void>;
  // Makes the admin an admin of any organization on the instance. Returns the new membership.
  joinOrganization(input: { userId: string; orgId: string }): Promise<TJoinedOrganization>;
};

export type TInstanceOrganizationTransaction = {
  // Each address becomes an org admin: accepted at once when it already has an account, invited otherwise.
  inviteAdmins(input: { organizationId: string; invite: AdminOrganizationInvite }): Promise<User[]>;
};

type TAddedMember = Awaited<ReturnType<ReturnType<TOrgUserMembershipService["within"]>["addMember"]>>;

export type TJoinedOrganization = Omit<TAddedMember, "roles"> & { role: string; orgId: string };

export class InstanceOrganizationService implements TInstanceOrganizationService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TInstanceManagementStores>,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgUserMembershipService: TOrgUserMembershipService,
    private readonly membershipService: TMembershipService,
    private readonly userService: TUserService,
    private readonly inviteeAccountService: TInviteeAccountService,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly licenseService: TLicenseService,
    private readonly usageMeteringService: TUsageMeteringService,
    private readonly mailer: TDomainMailer,
    private readonly config: TInstanceOrganizationConfig
  ) {}

  async authorizeCreate({ inviteAdminEmails }: { inviteAdminEmails: string[] }): Promise<AdminOrganizationInvite> {
    if (this.config.isCloud && !this.config.isDevelopmentMode) {
      throw new RuleViolationError({ message: "This endpoint is not supported for cloud instances" });
    }
    const invite = AdminOrganizationInvite.create(inviteAdminEmails);

    const plan = this.licenseService.getInstanceEntitlements().plan();
    if (plan.isLimited(PlanLimit.Identities)) {
      const { identitiesUsed } = await this.licenseService.getSeatUsage(null);
      if (plan.exceeds(PlanLimit.Identities, identitiesUsed)) {
        throw new RuleViolationError({
          name: "InviteUser",
          message: "Failed to invite member due to member limit reached. Upgrade plan to invite more members."
        });
      }
    }
    return invite;
  }

  within(tx: TTransaction): TInstanceOrganizationTransaction {
    return {
      inviteAdmins: async ({ organizationId, invite }) => {
        const admins = await this.inviteeAccountService.within(tx).findOrCreateInvitees([...invite.emails]);
        const memberships = this.orgUserMembershipService.within(tx);
        for (const admin of admins) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.addMember({
            orgId: organizationId,
            actor: Actor.user(admin.id),
            roles: adminRole,
            customRoleIds: new Map(),
            status: admin.isAccepted ? OrgMembershipStatus.Accepted : OrgMembershipStatus.Invited,
            inviteEmail: admin.username
          });
        }
        return admins;
      }
    };
  }

  async finishCreate({
    organization,
    admins,
    inviterUserId
  }: {
    organization: { id: string; name: string };
    admins: User[];
    inviterUserId: string;
  }): Promise<void> {
    await this.usageMeteringService.syncSeats(organization.id);
    this.usageMeteringService.emit(organization.id, Meter.PamIdentities);

    const inviter = await this.userService.findUser(inviterUserId);
    const mailed = { inviterFirstName: inviter?.firstName, inviterUsername: inviter?.email };
    await Promise.allSettled(
      admins.map(async (admin) => {
        const { email } = admin;
        if (!email) return;

        if (admin.isAccepted) {
          await this.mailer.sendMail({
            template: SmtpTemplates.OrgAssignment,
            subjectLine: "You've been added to an Infisical organization",
            recipients: [email],
            substitutions: {
              ...mailed,
              organizationName: organization.name,
              email,
              organizationId: organization.id,
              callback_url: `${this.config.siteUrl}/login?org_id=${organization.id}`
            }
          });
          return;
        }

        const token = await this.oneTimeTokenService.issue({
          type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
          userId: admin.id,
          orgId: organization.id
        });
        await this.mailer.sendMail({
          template: SmtpTemplates.OrgInvite,
          subjectLine: "Infisical organization invitation",
          recipients: [email],
          substitutions: {
            ...mailed,
            organizationName: organization.name,
            callback_url: `${this.config.siteUrl}/signupinvite?token=${token}&to=${encodeURIComponent(
              email
            )}&organization_id=${organization.id}`
          }
        });
      })
    );
  }

  async joinOrganization({ userId, orgId }: { userId: string; orgId: string }): Promise<TJoinedOrganization> {
    const admin = await this.userService.findUser(userId);
    if (!admin) throw new EntityNotFoundError({ message: "Could not find server admin user" });

    const org = await this.organizationsService.findAnyOrganization(orgId);
    if (!org) throw new EntityNotFoundError({ message: `Could not organization with ID "${orgId}"` });

    const existing = await this.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: org.id },
      Actor.user(admin.id)
    );
    if (existing) {
      throw new RuleViolationError({ message: `You are already a part of the organization with ID ${orgId}` });
    }

    const { roles: _roles, ...membership } = await this.transactionRunner.run(({ tx }) =>
      this.orgUserMembershipService.within(tx).addMember({
        orgId: org.id,
        actor: Actor.user(admin.id),
        roles: adminRole,
        customRoleIds: new Map(),
        status: OrgMembershipStatus.Accepted
      })
    );
    return { ...membership, role: OrgMembershipRole.Admin, orgId: org.id };
  }
}
