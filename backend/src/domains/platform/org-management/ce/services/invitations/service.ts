import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Membership, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { PlanLimit } from "@app/domains/platform/license/ce/module";
import {
  Organization,
  TOrganizationsService,
  TOrgUserMembershipService
} from "@app/domains/platform/organizations/ce/module";
import {
  EmailAddress,
  TFederatedAccountService,
  TInviteeAccountService,
  TokenType,
  TOneTimeTokenService,
  TUserService,
  User
} from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { unique } from "@app/lib/fn";
import { isDisposableEmail, validateEmail } from "@app/lib/validator";

import { InviteQuota } from "../../models/invite-quota";
import { TEmailDomainOwnership, TOidcEmailPolicy, TOrgSsoSettings } from "../dependencies";
import { findInvitationOrg, isEmailLoginEnabled } from "../helpers/invitation-orgs";
import { TInvitationMailService } from "../invitation-mail/service";
import { noInviteReservation, TInviteQuotaService } from "../invite-quota/service";

// A link to complete an invitation, returned instead of mailed when SMTP isn't configured.
export type TInviteLink = { email: string; link: string };

export type TInviteToOrgInput = {
  actor: TActorContext;
  // Emails, or identifiers the org's SSO aliases record (a UPN, say).
  usernames: string[];
  // A role slug; without one, the org's default role.
  role?: string;
  // Leaves out users who can already be granted something in the org, directly or through a group.
  skipUsersWithOrgAccess?: boolean;
};

export type TInvitationService = {
  // Invites people to the actor's org: accounts are created for addresses nobody holds yet, then Organizations adds
  // them, then they are mailed. Returns links instead of mail when SMTP isn't configured, and nothing when every one
  // of them is a member already.
  inviteToOrg(input: TInviteToOrgInput): Promise<{ signUpTokens?: TInviteLink[] }>;
};

export class InvitationService implements TInvitationService {
  constructor(
    private readonly userService: TUserService,
    private readonly inviteeAccountService: TInviteeAccountService,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly orgUserMembershipService: TOrgUserMembershipService,
    private readonly membershipService: TMembershipService,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoSettings: TOrgSsoSettings,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly emailDomainOwnership: TEmailDomainOwnership,
    private readonly oidcEmailPolicy: TOidcEmailPolicy,
    private readonly inviteQuotaService: TInviteQuotaService,
    private readonly invitationMailService: TInvitationMailService
  ) {}

  async inviteToOrg({
    actor,
    usernames,
    role,
    skipUsersWithOrgAccess
  }: TInviteToOrgInput): Promise<{ signUpTokens?: TInviteLink[] }> {
    const orgId = actor.org.id;
    if (isDisposableEmail(usernames)) {
      throw new RuleViolationError({ message: "Disposable emails are not allowed" });
    }
    const { org, sso } = await findInvitationOrg(this.organizationsService, this.orgSsoSettings, orgId);
    const isSubOrg = org.isSubOrg();
    // Read before any member is added, so a failed read can't leave them added and unmailed.
    const ssoLoginUrl = !isSubOrg && sso.isSsoEnforced ? await this.invitationMailService.findSsoLoginUrl(org) : null;
    const { existingUsers, newUserEmails } = await this.resolveUsers(
      usernames.map((username) => EmailAddress.normalize(username)),
      orgId,
      isSubOrg ? org.rootId : null
    );

    const scope = { scope: AccessScope.Organization as const, orgId };
    const existingMembers = await this.membershipService.getMembersByActors(
      scope,
      existingUsers.map((user) => Actor.user(user.id))
    );
    const skippedIds = new Set(existingMembers.map((membership) => membership.actor.id));
    if (skipUsersWithOrgAccess) {
      const withAccess = await this.membershipService.findUsersWithActiveOrgAccess(
        orgId,
        existingUsers.map((user) => user.id)
      );
      withAccess.forEach((userId) => skippedIds.add(userId));
    }
    if (!newUserEmails.length && existingUsers.every((user) => skippedIds.has(user.id))) return {};

    const emailLoginEnabled = await isEmailLoginEnabled(this.instanceConfigService);
    const newExistingUsers = existingUsers.filter((user) => !skippedIds.has(user.id));
    const addition = await this.orgUserMembershipService.authorizeUserAdd({
      actor,
      role,
      newMembers: newExistingUsers.map((user) => ({ id: user.id, email: user.email })),
      newUserEmails,
      assertInvitees: async () => {
        if (sso.isSsoEnforced) {
          await this.assertInviteesCanSignIn(orgId, [
            ...newExistingUsers.map((user) => user.email).filter((email): email is string => Boolean(email)),
            ...newUserEmails
          ]);
        }
        if (!isSubOrg) InviteQuota.assertInviteSize(newExistingUsers.length + newUserEmails.length);
      }
    });

    const requested = newExistingUsers.length + newUserEmails.length;
    const freePlan = isSubOrg ? null : await this.inviteQuotaService.findFreePlan(orgId);
    const reservation = freePlan ? await this.inviteQuotaService.reserve(orgId, requested) : noInviteReservation;
    const status = isSubOrg || !emailLoginEnabled ? OrgMembershipStatus.Accepted : OrgMembershipStatus.Invited;
    let candidates: User[];
    let addedUserIds: string[];
    try {
      const invitees = newUserEmails.length ? await this.inviteeAccountService.provisionInvitees(newUserEmails) : [];
      candidates = unique([...newExistingUsers, ...invitees], (user) => user.id);
      ({ addedUserIds } = await this.orgUserMembershipService.addUserMember({
        orgId,
        users: candidates.map((user) => ({
          userId: user.id,
          inviteEmail: status === OrgMembershipStatus.Invited ? (user.email ?? undefined) : undefined
        })),
        status,
        addition,
        inviteSeatPlan: freePlan?.isLimited(PlanLimit.Identities) ? freePlan : undefined
      }));
    } catch (error) {
      await reservation.release();
      throw error;
    }
    const dropped = requested - addedUserIds.length;
    if (dropped) await reservation.release(dropped);

    const added = new Set(addedUserIds);
    return this.mailNewMembers(
      actor,
      org,
      candidates.filter((user) => added.has(user.id)),
      emailLoginEnabled,
      ssoLoginUrl
    );
  }

  // An exact username first; whatever misses may be an IdP identifier the org's SSO aliases record, which lets a
  // provisioning system that only knows those name existing members. That runs before the email check, since an
  // identifier needn't look like an email.
  private async resolveUsers(
    usernames: string[],
    orgId: string,
    rootOrgId: string | null | undefined
  ): Promise<{ existingUsers: User[]; newUserEmails: string[] }> {
    const existingUsers = await this.userService.listUsersByUsernames(usernames);
    const unmatched = usernames.filter((username) => !existingUsers.some((user) => user.username === username));

    let aliasResolved: string[] = [];
    if (unmatched.length) {
      const { resolved, ambiguousIdentifiers } = await this.federatedAccountService.queryOrgMemberAccounts({
        identifiers: unmatched,
        orgId,
        rootOrgId
      });
      if (ambiguousIdentifiers.length) {
        throw new RuleViolationError({
          message: `Identifier(s) ${ambiguousIdentifiers
            .map((identifier) => `'${identifier}'`)
            .join(
              ", "
            )} match more than one SSO account in this organization. Invite the user by their email address instead, or contact support to resolve the duplicate.`
        });
      }
      aliasResolved = [...resolved.keys()];
      existingUsers.push(...[...resolved.values()].map((record) => User.restore(record)));
    }

    const newUserEmails = unique(
      unmatched.filter((username) => !aliasResolved.includes(username)).map((username) => username.toLowerCase()),
      (email) => email
    );
    const invalidEmails = newUserEmails.filter((email) => {
      try {
        validateEmail(email);
        return false;
      } catch {
        return true;
      }
    });
    if (invalidEmails.length) {
      throw new RuleViolationError({ message: `Invalid emails: ${invalidEmails.join(", ")}` });
    }
    return { existingUsers: unique(existingUsers, (user) => user.id), newUserEmails };
  }

  // An org enforcing SSO can only be joined by signing in through it, so an address that could never complete that
  // sign-in would leave a dead invitation.
  private async assertInviteesCanSignIn(orgId: string, emails: string[]): Promise<void> {
    const owned = await Promise.all(
      emails.map((email) => this.emailDomainOwnership.isEmailDomainOwnedBy({ email, orgId }))
    );
    const unverified = emails.filter((_, index) => !owned[index]);
    if (unverified.length) {
      throw new PermissionDeniedError({
        name: "InviteUser",
        message: `Failed to invite user(s) ${unverified.join(
          ", "
        )} due to org-level auth being enforced. Only users with a verified organization email domain can be invited.`
      });
    }
    const refused = await this.oidcEmailPolicy.findEmailsRefusedByOidc(orgId, emails);
    if (refused.length) {
      throw new PermissionDeniedError({
        name: "InviteUser",
        message: `Failed to invite user(s) ${refused.join(", ")} due to the organization's OIDC allowed email domain restrictions.`
      });
    }
  }

  private async mailNewMembers(
    actor: TActorContext,
    org: Organization,
    newMembers: User[],
    emailLoginEnabled: boolean,
    ssoLoginUrl: string | null
  ): Promise<{ signUpTokens: TInviteLink[] }> {
    const signUpTokens: TInviteLink[] = [];
    const inviter =
      actor.principal.type === ActorType.USER
        ? await this.userService.findUser(actor.principal.id)
        : { firstName: "Platform Identity", email: "identity" };

    if (org.isSubOrg()) {
      // Only people who accepted the root org's invitation hear about the sub-org.
      const rootMemberships = await this.membershipService.getMembersByActors(
        { scope: AccessScope.Organization, orgId: org.rootId },
        newMembers.map((user) => Actor.user(user.id))
      );
      const acceptedIds = new Set(
        rootMemberships
          .filter((membership: Membership) => membership.isAccepted)
          .map((membership) => membership.actor.id)
      );
      const emails = newMembers
        .filter((user) => user.email && acceptedIds.has(user.id))
        .map((user) => user.email as string);
      if (emails.length) {
        await this.invitationMailService.sendSubOrgInvite(org, emails);
      }
    } else if (ssoLoginUrl) {
      const emails = newMembers.map((user) => user.email).filter((email): email is string => Boolean(email));
      if (!this.invitationMailService.canSendMail()) {
        emails.forEach((email) => signUpTokens.push({ email, link: ssoLoginUrl }));
      }
      await Promise.allSettled(
        emails.map((email) =>
          this.invitationMailService.sendOrgInvite({
            recipient: email,
            inviter,
            organizationName: org.name,
            callbackUrl: ssoLoginUrl
          })
        )
      );
    } else if (emailLoginEnabled) {
      await Promise.allSettled(
        newMembers.map(async (user) => {
          const token = await this.oneTimeTokenService.issue({
            type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
            userId: user.id,
            orgId: org.id
          });
          if (!user.email) return;
          if (!this.invitationMailService.canSendMail()) {
            signUpTokens.push({
              email: user.email,
              link: this.invitationMailService.signupLink(token, user.email, org.id)
            });
          }
          await this.invitationMailService.sendOrgInvite({
            recipient: user.email,
            inviter,
            organizationName: org.name,
            callbackUrl: this.invitationMailService.signupInviteUrl(token, user.email, org.id)
          });
        })
      );
    }
    return { signUpTokens };
  }
}
