import { AccessScope, OrganizationActionScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import {
  Membership,
  TDueInvitation,
  TMembershipRecord,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Plan, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  Organization,
  TOrganizationsService,
  TOrgMembershipService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  TFederatedAccountService,
  TInviteeAccountService,
  TokenType,
  TOneTimeTokenService,
  TUserService,
  User
} from "@app/domains/platform/user-accounts/ce/module";
import { ActorType, AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { applyJitter } from "@app/lib/dates";
import { delay } from "@app/lib/delay";
import { unique } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { SsoProvider } from "@app/lib/types";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";

import { InviteQuota } from "../../models/invite-quota";
import {
  TEmailDomainOwnership,
  TInviteQuotaCache,
  TOidcEmailPolicy,
  TOrgSsoEnforcement,
  TOrgSsoMethods,
  TOrgSsoSettings
} from "../dependencies";

export type TInvitationConfig = {
  siteUrl?: string;
  isCloud: boolean;
  isSmtpConfigured: boolean;
  authSecret: string;
  signupTokenLifetime: string;
};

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

// The membership row as the super-admin resend has always answered it.
export type TResentMembership = Omit<TMembershipRecord, "roles"> & { orgId: string; role: string };

export type TInvitationService = {
  // Invites people to the actor's org: accounts are created for addresses nobody holds yet, then Organizations adds
  // them, then they are mailed. Returns links instead of mail when SMTP isn't configured, and nothing when every one
  // of them is a member already.
  inviteToOrg(input: TInviteToOrgInput): Promise<{ signUpTokens?: TInviteLink[] }>;
  resendInvitation(input: {
    actor: TActorContext;
    orgId: string;
    membershipId: string;
  }): Promise<{ signupToken?: TInviteLink }>;
  // A server admin's resend: no permission check, quota or reminder stamp.
  resendInvitationAsServerAdmin(input: {
    orgId: string;
    membershipId: string;
    adminUserId: string;
  }): Promise<TResentMembership>;
  // Spends the invitation code and, when the invitee may finish signing up with a password, issues a signup token.
  verifyInvitation(input: {
    orgId: string;
    email: string;
    code: string;
  }): Promise<{ token?: string; organizationName: string }>;
  // The daily reminder of invitations nobody accepted.
  notifyInvitedUsers(): Promise<void>;
};

type TInviteReservation = { release(count?: number): Promise<void> };

const noReservation: TInviteReservation = { release: async () => {} };

const ORG_INVITE_SUBJECT = "Infisical organization invitation";

export class InvitationService implements TInvitationService {
  constructor(
    private readonly userService: TUserService,
    private readonly inviteeAccountService: TInviteeAccountService,
    private readonly inviteQuotaCache: TInviteQuotaCache,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly orgMembershipService: TOrgMembershipService,
    private readonly membershipService: Pick<
      TMembershipService,
      | "getMember"
      | "getMemberById"
      | "getMembersByActors"
      | "findUsersWithActiveOrgAccess"
      | "listInvitationsDue"
      | "markInvited"
    >,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoMethods: TOrgSsoMethods,
    private readonly orgSsoSettings: TOrgSsoSettings,
    private readonly licenseService: TLicenseService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly emailDomainOwnership: TEmailDomainOwnership,
    private readonly oidcEmailPolicy: TOidcEmailPolicy,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly mailer: TDomainMailer,
    private readonly config: TInvitationConfig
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
    const { org, sso } = await this.findOrg(orgId);
    const isSubOrg = org.isSubOrg();
    // Read before any member is added, so a failed read can't leave them added and unmailed.
    const ssoLoginUrl = !isSubOrg && sso.isSsoEnforced ? await this.findSsoLoginUrl(org) : null;
    const { existingUsers, newUserEmails } = await this.resolveUsers(
      usernames.map((username) => sanitizeEmail(username)),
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

    const isEmailLoginEnabled = await this.isEmailLoginEnabled();
    const newExistingUsers = existingUsers.filter((user) => !skippedIds.has(user.id));
    const addition = await this.orgMembershipService.authorizeUserAdd({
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
    const freePlan = isSubOrg ? null : await this.findFreePlan(orgId);
    const reservation = freePlan ? await this.reserveInvites(orgId, requested) : noReservation;
    const status = isSubOrg || !isEmailLoginEnabled ? OrgMembershipStatus.Accepted : OrgMembershipStatus.Invited;
    let candidates: User[];
    let addedUserIds: string[];
    try {
      const invitees = newUserEmails.length ? await this.inviteeAccountService.provisionInvitees(newUserEmails) : [];
      candidates = unique([...newExistingUsers, ...invitees], (user) => user.id);
      ({ addedUserIds } = await this.orgMembershipService.addUserMember({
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
      isEmailLoginEnabled,
      ssoLoginUrl
    );
  }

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
    if (membership.status !== OrgMembershipStatus.Invited) {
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

    if (!isSsoEnforced && !(await this.isEmailLoginEnabled())) {
      if (!membership.assignsRole(OrgMembershipRole.Admin)) {
        throw new RuleViolationError({
          message:
            "Failed to resend the invitation because email login is disabled on this instance. The invitee can join by signing in with one of the enabled login methods."
        });
      }
    }

    const inviteeEmail = invitee.email as string;
    // Only a mailed invitation counts: without SMTP the caller gets the link instead. A step that fails before the mail
    // goes out gives the reservation back.
    const reservation =
      this.config.isSmtpConfigured && (await this.findFreePlan(orgId))
        ? await this.reserveInvites(orgId, 1)
        : noReservation;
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
      callbackUrl = await releaseOnFailure(() => this.findSsoLoginUrl(org));
      if (!this.config.isSmtpConfigured) return { signupToken: { email: inviteeEmail, link: callbackUrl } };
    } else {
      const token = await releaseOnFailure(() =>
        this.oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_ORG_INVITATION, userId: invitee.id, orgId })
      );
      if (!this.config.isSmtpConfigured) {
        return {
          signupToken: {
            email: inviteeEmail,
            link: `${this.siteUrl}/signupinvite?token=${token}&to=${inviteeEmail}&organization_id=${org?.id}`
          }
        };
      }
      callbackUrl = this.signupInviteUrl(token, inviteeEmail, org?.id);
    }

    await releaseOnFailure(() =>
      this.sendOrgInvite({ recipient: inviteeEmail, inviter: invitingUser, organizationName: org?.name, callbackUrl })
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
    adminUserId: string;
  }): Promise<TResentMembership> {
    const membership = await this.membershipService.getMemberById(membershipId);
    if (!membership?.isInScope({ scope: AccessScope.Organization, orgId })) {
      throw new EntityNotFoundError({ name: "Organization Membership", message: "Organization membership not found" });
    }
    if (membership.status === OrgMembershipStatus.Accepted) {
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
    const serverAdmin = await this.userService.findUser(adminUserId);
    const token = await this.oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
      userId: membership.actor.id,
      orgId
    });
    await this.sendOrgInvite({
      recipient: inviteEmail,
      inviter: serverAdmin,
      organizationName: org?.name,
      callbackUrl: this.signupInviteUrl(token, inviteEmail, orgId)
    });

    const { roles: _roles, ...row } = membership.toJSON();
    return { ...row, orgId, role: "" };
  }

  async verifyInvitation({
    orgId,
    email,
    code
  }: {
    orgId: string;
    email: string;
    code: string;
  }): Promise<{ token?: string; organizationName: string }> {
    const user = await this.userService.findUserByUsername(email, { readFrom: ReadFrom.Primary });
    if (!user) throw new EntityNotFoundError({ message: "User not found" });

    const membership = await this.membershipService.getMember(
      { scope: AccessScope.Organization, orgId },
      Actor.user(user.id)
    );
    if (membership?.status !== OrgMembershipStatus.Invited) {
      if (membership?.status === OrgMembershipStatus.Accepted) {
        throw new RuleViolationError({ message: "User is already a member of this organization" });
      }
      throw new EntityNotFoundError({ message: "No pending invitation found" });
    }

    await this.oneTimeTokenService.consume({
      type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
      userId: user.id,
      orgId,
      code
    });
    const { org, sso } = await this.findOrg(orgId);
    await this.userService.markEmailVerified(user);

    // An account that already finished signing up is accepted into the org when it next signs in.
    if (user.isAccepted) return { organizationName: org.name };

    const isAdminInvite = membership.assignsRole(OrgMembershipRole.Admin);
    if (!isAdminInvite && !(await this.isEmailLoginEnabled())) return { organizationName: org.name };
    if (sso.isSsoEnforced && !(sso.allowsAdminBypass && isAdminInvite)) return { organizationName: org.name };

    const token = crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.SIGNUP_TOKEN,
        userId: user.id,
        // The invitation the signup started from, so completing the account attributes it to this org.
        organizationId: orgId
      },
      this.config.authSecret,
      { expiresIn: this.config.signupTokenLifetime as never }
    );
    return { token, organizationName: org.name };
  }

  async notifyInvitedUsers(): Promise<void> {
    logger.info(`daily-resource-cleanup: notify invited users started`);
    const due = await this.membershipService.listInvitationsDue();

    const orgs = new Map<string, { org: Organization; isSsoEnforced: boolean } | null>();
    for (const { orgId } of due) {
      if (!orgs.has(orgId)) {
        // eslint-disable-next-line no-await-in-loop
        const [org, sso] = await Promise.all([
          this.organizationsService.findAnyOrganization(orgId),
          this.orgSsoSettings.findSettings(orgId)
        ]);
        orgs.set(orgId, org && sso ? { org, isSsoEnforced: sso.isSsoEnforced } : null);
      }
    }
    const invitations = due.flatMap((invitation) => {
      const found = orgs.get(invitation.orgId);
      return found && invitation.inviteEmail ? [{ ...invitation, inviteEmail: invitation.inviteEmail, ...found }] : [];
    });

    const authMethods = await this.orgSsoMethods.findOrgAuthMethods(
      unique(invitations.filter(({ isSsoEnforced }) => isSsoEnforced).map(({ org }) => org.id))
    );
    const tokens = await this.oneTimeTokenService.issueMany(
      invitations
        .filter(({ isSsoEnforced }) => !isSsoEnforced)
        .map(({ userId, orgId }) => ({ type: TokenType.TOKEN_EMAIL_ORG_INVITATION, userId, orgId }))
    );
    const tokenByUserOrg = new Map(tokens.map((issued) => [`${issued.userId}:${issued.orgId}`, issued.token]));

    const notified: string[] = [];
    await Promise.all(
      invitations.map(
        async ({
          membershipId,
          userId,
          inviteEmail,
          org,
          isSsoEnforced
        }: TDueInvitation & { inviteEmail: string; org: Organization; isSsoEnforced: boolean }) => {
          let callbackUrl: string;
          if (isSsoEnforced) {
            callbackUrl = this.ssoLoginUrl(org, authMethods.get(org.id));
          } else {
            const token = tokenByUserOrg.get(`${userId}:${org.id}`);
            if (!token) return;
            callbackUrl = this.signupInviteUrl(token, inviteEmail, org.id);
          }

          await delay(Math.max(0, applyJitter(0, 2000)));
          try {
            await this.mailer.sendMail({
              template: SmtpTemplates.OrgInvite,
              subjectLine: `Reminder: You have been invited to ${org.name} on Infisical`,
              recipients: [inviteEmail],
              substitutions: { organizationName: org.name, callback_url: callbackUrl }
            });
            notified.push(membershipId);
          } catch (err) {
            logger.error(err, `daily-resource-cleanup: notify invited users failed to send email`);
          }
        }
      )
    );

    if (notified.length) await this.membershipService.markInvited(notified);
    logger.info(`daily-resource-cleanup: notify invited users completed`);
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
    isEmailLoginEnabled: boolean,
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
          .filter((membership: Membership) => membership.status === OrgMembershipStatus.Accepted)
          .map((membership) => membership.actor.id)
      );
      const emails = newMembers
        .filter((user) => user.email && acceptedIds.has(user.id))
        .map((user) => user.email as string);
      if (emails.length) {
        await this.mailer.sendMail({
          template: SmtpTemplates.SubOrgInvite,
          subjectLine: "Infisical sub-organization invitation",
          recipients: emails,
          substitutions: {
            subOrganizationName: org.slug,
            callback_url: `${this.siteUrl}/organizations/${org.id}/projects`
          }
        });
      }
    } else if (ssoLoginUrl) {
      const emails = newMembers.map((user) => user.email).filter((email): email is string => Boolean(email));
      if (!this.config.isSmtpConfigured) {
        emails.forEach((email) => signUpTokens.push({ email, link: ssoLoginUrl }));
      }
      await Promise.allSettled(
        emails.map((email) =>
          this.sendOrgInvite({ recipient: email, inviter, organizationName: org.name, callbackUrl: ssoLoginUrl })
        )
      );
    } else if (isEmailLoginEnabled) {
      await Promise.allSettled(
        newMembers.map(async (user) => {
          const token = await this.oneTimeTokenService.issue({
            type: TokenType.TOKEN_EMAIL_ORG_INVITATION,
            userId: user.id,
            orgId: org.id
          });
          if (!user.email) return;
          if (!this.config.isSmtpConfigured) {
            signUpTokens.push({
              email: user.email,
              link: `${this.siteUrl}/signupinvite?token=${token}&to=${user.email}&organization_id=${org.id}`
            });
          }
          await this.sendOrgInvite({
            recipient: user.email,
            inviter,
            organizationName: org.name,
            callbackUrl: this.signupInviteUrl(token, user.email, org.id)
          });
        })
      );
    }
    return { signUpTokens };
  }

  // A free cloud plan; invitations on any other plan are not counted.
  private async findFreePlan(orgId: string): Promise<Plan | null> {
    if (!this.config.isCloud) return null;
    const plan = await this.licenseService.getPlan(orgId);
    return plan.isPaid ? null : plan;
  }

  private async reserveInvites(orgId: string, count: number): Promise<TInviteReservation> {
    if (count <= 0) return noReservation;
    const quota = InviteQuota.today(orgId);
    if (await this.inviteQuotaCache.reserve(quota, count)) {
      return {
        release: async (released = count) => {
          if (released <= 0) return;
          try {
            await this.inviteQuotaCache.release(quota, Math.min(released, count));
          } catch (error) {
            logger.error(
              error,
              `orgInviteQuota: failed to release invite reservation [orgId=${orgId}] [day=${quota.day}]`
            );
          }
        }
      };
    }
    const used = await this.inviteQuotaCache.findUsed(quota);
    logger.warn(
      `orgInviteQuota: free plan organization reached its daily invite limit [orgId=${orgId}] [day=${quota.day}] [requested=${count}] [used=${used}]`
    );
    throw InviteQuota.exceeded(used);
  }

  private get siteUrl(): string {
    return this.config.siteUrl ?? "";
  }

  private async findOrg(orgId: string): Promise<{ org: Organization; sso: TOrgSsoEnforcement }> {
    const [org, sso] = await Promise.all([
      this.organizationsService.findAnyOrganization(orgId),
      this.orgSsoSettings.findSettings(orgId)
    ]);
    if (!org || !sso) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
    return { org, sso };
  }

  private sendOrgInvite({
    recipient,
    inviter,
    organizationName,
    callbackUrl
  }: {
    recipient: string;
    inviter: { firstName: string | null; email: string | null } | null;
    organizationName: string | undefined;
    callbackUrl: string;
  }) {
    return this.mailer.sendMail({
      template: SmtpTemplates.OrgInvite,
      subjectLine: ORG_INVITE_SUBJECT,
      recipients: [recipient],
      substitutions: {
        inviterFirstName: inviter?.firstName,
        inviterUsername: inviter?.email,
        organizationName,
        callback_url: callbackUrl
      }
    });
  }

  private async isEmailLoginEnabled(): Promise<boolean> {
    return (await this.instanceConfigService.getLoginPolicy()).allows(LoginMethod.EMAIL);
  }

  private async findSsoLoginUrl(org: Organization): Promise<string> {
    const authMethods = await this.orgSsoMethods.findOrgAuthMethods([org.id]);
    return this.ssoLoginUrl(org, authMethods.get(org.id));
  }

  // LDAP signs in with credentials and has no redirect, so it goes to the org's LDAP login form.
  private ssoLoginUrl(org: Organization, authMethod: SsoProvider | undefined): string {
    const slug = encodeURIComponent(org.slug);
    if (authMethod === SsoProvider.Oidc) return `${this.siteUrl}/api/v1/sso/oidc/login?orgSlug=${slug}`;
    if (authMethod === SsoProvider.Saml) return `${this.siteUrl}/api/v1/sso/redirect/saml2/organizations/${slug}`;
    if (authMethod === SsoProvider.Ldap) return `${this.siteUrl}/login/ldap?organizationSlug=${slug}`;
    return `${this.siteUrl}/login`;
  }

  private signupInviteUrl(token: string, email: string, orgId: string | undefined): string {
    return `${this.siteUrl}/signupinvite?token=${token}&to=${encodeURIComponent(email)}&organization_id=${orgId}`;
  }
}
