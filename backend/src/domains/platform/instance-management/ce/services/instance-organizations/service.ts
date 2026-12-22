import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { TTransaction } from "@app/domains/lib/transactions";
import { Actor, TMembershipRecord, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { Meter, PlanLimit, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  InviteSeats,
  TOrganizationsService,
  TOrgUserMembershipService
} from "@app/domains/platform/organizations/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";
import {
  TInviteeAccountService,
  TokenType,
  TOneTimeTokenService,
  TUserService,
  User
} from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { AdminOrganizationInvite } from "../../models/admin-organization-invite";

export type TInstanceOrganizationConfig = { isCloud: boolean; isDevelopmentMode: boolean; siteUrl?: string };

const adminRole = [{ role: OrgMembershipRole.Admin, isTemporary: false }];

// Callers check the actor is an instance admin. Org create is still legacy code, so the legacy caller owns that
// transaction: authorizeCreate first, within(tx).inviteAdmins after its org create, finishCreate after the commit.
export type TInstanceOrganizationService = {
  // A page of root orgs by name. search matches name or slug. isMember is about viewerUserId.
  listOrganizations(input: {
    search?: string;
    limit: number;
    offset: number;
    viewerUserId?: string;
  }): Promise<{ organizations: TAdminOrganization[]; totalCount: number }>;
  // The org's own user members, ghosts left out.
  listOrganizationMembers(orgId: string): Promise<TAdminOrganizationMember[]>;
  // Refuses an admin removing their own membership. Returns the membership's role for the response. The removal
  // itself is still legacy code.
  authorizeMemberRemoval(input: {
    organizationId: string;
    membershipId: string;
    removedByUserId?: string;
  }): Promise<{ role: string }>;
  // Refuses on Infisical Cloud and when the instance has no seat left.
  authorizeCreate(input: { inviteAdminEmails: string[] }): Promise<AdminOrganizationInvite>;
  within(tx: TTransaction): TInstanceOrganizationTransaction;
  // Syncs seats and mails each admin. A failed mail doesn't fail the create.
  finishCreate(input: {
    organization: { id: string; name: string };
    admins: User[];
    inviterUserId: string;
  }): Promise<void>;
  // Makes the caller an admin of any org on the instance. Returns the new membership.
  joinOrganization(input: { userId: string; orgId: string }): Promise<TJoinedOrganization>;
};

export type TInstanceOrganizationTransaction = {
  // Existing accounts are accepted right away, new ones get an invite.
  inviteAdmins(input: { organizationId: string; invite: AdminOrganizationInvite }): Promise<User[]>;
};

export type TJoinedOrganization = Omit<TMembershipRecord, "roles"> & { role: string; orgId: string };

// Counts cover the org itself, not its sub-orgs. Ghost users are never counted.
export type TAdminOrganization = {
  id: string;
  name: string;
  slug: string;
  memberCount: number;
  projectCount: number;
  hasAcceptedAdmin: boolean;
  isMember: boolean;
};

export type TAdminOrganizationMember = {
  user: { id: string; email: string | null; username: string; firstName: string | null; lastName: string | null };
  membershipId: string;
  status: string | null;
  // A custom role's name or a built-in role's slug. roleId is set for a custom role only.
  role: string;
  roleId: string | null;
};

export class InstanceOrganizationService implements TInstanceOrganizationService {
  constructor(
    private readonly organizationsService: TOrganizationsService,
    private readonly orgUserMembershipService: TOrgUserMembershipService,
    private readonly membershipService: TMembershipService,
    private readonly userService: TUserService,
    private readonly projectsService: TProjectsService,
    private readonly inviteeAccountService: TInviteeAccountService,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly licenseService: TLicenseService,
    private readonly usageMeteringService: TUsageMeteringService,
    private readonly mailer: TDomainMailer,
    private readonly config: TInstanceOrganizationConfig
  ) {}

  async listOrganizations({
    search,
    limit,
    offset,
    viewerUserId
  }: {
    search?: string;
    limit: number;
    offset: number;
    viewerUserId?: string;
  }): Promise<{ organizations: TAdminOrganization[]; totalCount: number }> {
    const { organizations, totalCount } = await this.organizationsService.listRootOrganizations({
      search,
      limit,
      offset
    });
    const orgIds = organizations.map((org) => org.id);
    const [memberCounts, admins, projectCounts, viewerMemberships] = await Promise.all([
      this.membershipService.countUserMembersInOrgs(orgIds),
      this.membershipService.listUserRoleAssignmentsInOrgs({ orgIds, role: OrgMembershipRole.Admin }),
      this.projectsService.countOrgProjects(orgIds),
      viewerUserId ? this.membershipService.listUserOrgMemberships(viewerUserId) : []
    ]);
    // listUsersByIds leaves ghosts out, so an admin it doesn't return is one.
    const realAdminIds = new Set(
      (await this.userService.listUsersByIds([...new Set(admins.map((admin) => admin.userId))])).map((user) => user.id)
    );
    const memberCountByOrg = new Map(memberCounts.map((row) => [row.orgId, row.count]));
    const projectCountByOrg = new Map(projectCounts.map((row) => [row.orgId, row.count]));
    const viewerOrgIds = new Set(viewerMemberships.map((membership) => membership.orgId));

    return {
      totalCount,
      organizations: organizations.map((org) => {
        const adminIds = new Set(admins.filter((admin) => admin.orgId === org.id).map((admin) => admin.userId));
        const ghostCount = [...adminIds].filter((userId) => !realAdminIds.has(userId)).length;
        return {
          id: org.id,
          name: org.name,
          slug: org.slug,
          // A ghost user is always an accepted admin of its org, so the admins hold every ghost to leave out.
          memberCount: Math.max((memberCountByOrg.get(org.id) ?? 0) - ghostCount, 0),
          projectCount: projectCountByOrg.get(org.id) ?? 0,
          hasAcceptedAdmin: adminIds.size > ghostCount,
          isMember: viewerOrgIds.has(org.id)
        };
      })
    };
  }

  async listOrganizationMembers(orgId: string): Promise<TAdminOrganizationMember[]> {
    const org = await this.organizationsService.findRootOrganization(orgId);
    if (!org) throw new EntityNotFoundError({ message: `Could not find organization with ID "${orgId}"` });

    const memberships = await this.membershipService.listMembers(
      { scope: AccessScope.Organization, orgId },
      { actorType: ActorType.USER }
    );
    const users = new Map(
      (await this.userService.listUsersByIds(memberships.map((membership) => membership.actor.id))).map((user) => [
        user.id,
        user
      ])
    );
    return memberships.flatMap((membership) => {
      const user = users.get(membership.actor.id);
      if (!user) return [];
      const [role] = membership.roles;
      return [
        {
          user: {
            id: user.id,
            email: user.email,
            username: user.username,
            firstName: user.firstName,
            lastName: user.lastName
          },
          membershipId: membership.id,
          status: membership.status,
          role: role?.displayName ?? OrgMembershipRole.NoAccess,
          roleId: role?.customRoleId ?? null
        }
      ];
    });
  }

  async authorizeMemberRemoval({
    organizationId,
    membershipId,
    removedByUserId
  }: {
    organizationId: string;
    membershipId: string;
    removedByUserId?: string;
  }): Promise<{ role: string }> {
    const found = await this.membershipService.getMemberById(membershipId);
    const membership =
      found?.scope === AccessScope.Organization &&
      found.orgId === organizationId.toLowerCase() &&
      found.actor.type === ActorType.USER
        ? found
        : null;
    // A user and a machine identity get different not-found messages for a missing membership. Both are API contract.
    if (removedByUserId) {
      if (!membership) {
        throw new EntityNotFoundError({
          name: "Organization Membership",
          message: "Organization membership not found"
        });
      }
      if (membership.actor.id === removedByUserId) {
        throw new RuleViolationError({
          message: "You cannot remove yourself from the organization from the instance management panel."
        });
      }
    }
    const [role] = membership?.roles ?? [];
    if (!role) throw new EntityNotFoundError({ name: "Membership Role", message: "Membership role not found" });
    return { role: role.role };
  }

  async authorizeCreate({ inviteAdminEmails }: { inviteAdminEmails: string[] }): Promise<AdminOrganizationInvite> {
    if (this.config.isCloud && !this.config.isDevelopmentMode) {
      throw new RuleViolationError({ message: "This endpoint is not supported for cloud instances" });
    }
    const invite = AdminOrganizationInvite.create(inviteAdminEmails);

    const plan = this.licenseService.getInstanceEntitlements().plan();
    if (plan.isLimited(PlanLimit.Identities)) {
      InviteSeats.assertNotFull(plan, (await this.licenseService.getSeatUsage(null)).identitiesUsed);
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
    const inviterDetails = { inviterFirstName: inviter?.firstName, inviterUsername: inviter?.email };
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
              ...inviterDetails,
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
            ...inviterDetails,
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

    // addUserMember checks for an existing membership and adds the new one in its own transaction.
    const { addedUserIds } = await this.orgUserMembershipService.addUserMember({
      orgId: org.id,
      users: [{ userId: admin.id }],
      status: OrgMembershipStatus.Accepted,
      addition: { orgId: org.id, roles: adminRole, customRoleIds: new Map() }
    });
    if (!addedUserIds.length) {
      throw new RuleViolationError({ message: `You are already a part of the organization with ID ${orgId}` });
    }

    const joined = await this.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: org.id },
      Actor.user(admin.id),
      { readFrom: ReadFrom.Primary }
    );
    if (!joined) throw new EntityNotFoundError({ message: "Organization membership not found" });
    const { roles: _roles, ...membership } = joined.toJSON();
    return { ...membership, role: OrgMembershipRole.Admin, orgId: org.id };
  }
}
