import { AccessScope, OrganizationActionScope, OrgMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TMembershipRecord, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TokenType, TOneTimeTokenService, TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { TOrgSsoSettings } from "../dependencies";
import { isEmailLoginEnabled } from "../helpers/invitation-orgs";
import { TInvitationMailService } from "../invitation-mail/service";
import { TInviteLink } from "../invitations/service";
import { noInviteReservation, TInviteQuotaService } from "../invite-quota/service";

// The membership row as the super-admin resend has always answered it.
export type TResentMembership = Omit<TMembershipRecord, "roles"> & { orgId: string; role: string };

export type TInvitationResendService = {
  resendInvitation(input: {
    actor: TActorContext;
    orgId: string;
    membershipId: string;
  }): Promise<{ signupToken?: TInviteLink }>;
  // A server admin's resend: no permission check, quota or reminder stamp.
  resendInvitationAsServerAdmin(input: {
    orgId: string;
    membershipId: string;
    // Unset when a machine identity resends: the mail then names no inviter.
    adminUserId?: string;
  }): Promise<TResentMembership>;
};

export class InvitationResendService implements TInvitationResendService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly userService: TUserService,
    private readonly membershipService: TMembershipService,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoSettings: TOrgSsoSettings,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly inviteQuotaService: TInviteQuotaService,
    private readonly invitationMailService: TInvitationMailService
  ) {}

  async resendInvitation({
    actor,
    orgId,
    membershipId
  }: {
    actor: TActorContext;
    orgId: string;
    membershipId: string;
  }): Promise<{ signupToken?: TInviteLink }> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionMemberActions.Create, subject: OrgPermissionSubjects.Member });

    const invitingUser = await this.userService.findUser(actor.principal.id);
    const [org, sso] = await Promise.all([
      this.organizationsService.findAnyOrganization(orgId),
      this.orgSsoSettings.findSettings(orgId)
    ]);
    const isSsoEnforced = Boolean(org && sso?.isSsoEnforced);
    const membership = await this.membershipService.getMemberById(membershipId);
    const invitee =
      membership?.isInScope({ scope: AccessScope.Organization, orgId }) && membership.actor.type === ActorType.USER
        ? await this.userService.findUser(membership.actor.id)
        : null;
    if (!membership || !invitee) {
      throw new EntityNotFoundError({ message: `Organization membership with ID '${membershipId}' not found` });
    }
    if (!membership.isPendingInvitation) {
      throw new RuleViolationError({ message: "Organization invitation already accepted" });
    }

    const inviteePermissions = await this.orgPermissionService.getGrantPermissions({
      actor: { type: ActorType.USER, id: invitee.id, name: invitee.username ?? "" },
      orgId
    });
    if (inviteePermissions.length) {
      permission.assertBounds({
        actions: OrgPermissionMemberActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Member,
        targets: inviteePermissions.map((grant) => ({ permission: grant })),
        message: "Failed to resend the invitation of this org member"
      });
    }

    if (!isSsoEnforced && !(await isEmailLoginEnabled(this.instanceConfigService))) {
      if (!membership.assignsRole(OrgMembershipRole.Admin)) {
        throw new RuleViolationError({
          message:
            "Failed to resend the invitation because email login is disabled on this instance. The invitee can join by signing in with one of the enabled login methods."
        });
      }
    }

    const inviteeEmail = invitee.email as string;
    const canSendMail = this.invitationMailService.canSendMail();
    // Only a mailed invitation counts: without SMTP the caller gets the link instead. A step that fails before the mail
    // goes out gives the reservation back.
    const reservation =
      canSendMail && (await this.inviteQuotaService.findFreePlan(orgId))
        ? await this.inviteQuotaService.reserve(orgId, 1)
        : noInviteReservation;
    const releaseOnFailure = async <T>(step: () => Promise<T>) => {
      try {
        return await step();
      } catch (error) {
        await reservation.release();
        throw error;
      }
    };

    let callbackUrl: string;
    if (org && isSsoEnforced) {
      callbackUrl = await releaseOnFailure(() => this.invitationMailService.findSsoLoginUrl(org));
      if (!canSendMail) return { signupToken: { email: inviteeEmail, link: callbackUrl } };
    } else {
      const token = await releaseOnFailure(() =>
        this.oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_ORG_INVITATION, userId: invitee.id, orgId })
      );
      if (!canSendMail) {
        return {
          signupToken: {
            email: inviteeEmail,
            link: this.invitationMailService.signupLink(token, inviteeEmail, org?.id)
          }
        };
      }
      callbackUrl = this.invitationMailService.signupInviteUrl(token, inviteeEmail, org?.id);
    }

    await releaseOnFailure(() =>
      this.invitationMailService.sendOrgInvite({
        recipient: inviteeEmail,
        inviter: invitingUser,
        organizationName: org?.name,
        callbackUrl
      })
    );
    await this.membershipService.markInvited([membership.id]);
    return { signupToken: undefined };
  }

  async resendInvitationAsServerAdmin({
    orgId,
    membershipId,
    adminUserId
  }: {
    orgId: string;
    membershipId: string;
    adminUserId?: string;
  }): Promise<TResentMembership> {
    const membership = await this.membershipService.getMemberById(membershipId);
    if (!membership?.isInScope({ scope: AccessScope.Organization, orgId })) {
      throw new EntityNotFoundError({ name: "Organization Membership", message: "Organization membership not found" });
    }
    if (membership.isAccepted) {
      throw new RuleViolationError({ message: "This user has already accepted their invitation." });
    }
    if (membership.actor.type !== ActorType.USER) {
      throw new EntityNotFoundError({ message: "Cannot find user associated with Org Membership." });
    }
    const { inviteEmail } = membership;
    if (!inviteEmail) {
      throw new RuleViolationError({ message: "No invite email associated with user." });
    }

    const org = await this.organizationsService.findAnyOrganization(orgId);
    const serverAdmin = adminUserId ? await this.userService.findUser(adminUserId) : null;
    const token = await this.oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
      userId: membership.actor.id,
      orgId
    });
    await this.invitationMailService.sendOrgInvite({
      recipient: inviteEmail,
      inviter: serverAdmin,
      organizationName: org?.name,
      callbackUrl: this.invitationMailService.signupInviteUrl(token, inviteEmail, orgId)
    });

    const { roles: _roles, ...row } = membership.toJSON();
    return { ...row, orgId, role: "" };
  }
}
