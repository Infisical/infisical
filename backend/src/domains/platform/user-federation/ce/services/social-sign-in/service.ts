import { OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  LoginMethod,
  SignUpRefusal,
  TInstanceConfigService
} from "@app/domains/platform/instance-config-core/ce/module";
import { TOrganizationsService, TOrgMembershipService } from "@app/domains/platform/organizations/ce/module";
import {
  TExternalAccountResolution,
  TFederatedAccountService,
  TProviderSession,
  TResolveExternalAccountInput,
  TUserRecord,
  UserAliasType
} from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { isDisposableEmail, sanitizeEmail, validateEmail } from "@app/lib/validator";

import { resolveAndAdmitExternalAccount, TAccountAdmission } from "../helpers/account-admission";

export type TSocialSignInInput = {
  email: string;
  firstName: string;
  lastName?: string;
  authMethod: AuthMethod;
  callbackPort?: number;
  orgSlug?: string;
  providerUserId: string;
  // Whether the provider itself guarantees the address (Google email_verified, a GitHub verified email, GitLab
  // confirmed_at). When it does, our own verification step is skipped.
  isEmailVerifiedByProvider: boolean;
  ip: string;
  userAgent: string;
};

export type TSocialSignIn = TProviderSession & {
  user: TUserRecord;
  // This sign-in is the one that completed the account, so the caller sends the sign-up telemetry once.
  didCompleteSignup: boolean;
  // Meaningful only with didCompleteSignup: the completed sign-up was an invited user's.
  wasInvited: boolean;
  authMethod: AuthMethod;
  orgId: string;
  orgName?: string;
};

export type TSocialSignInConfig = { isCloud: boolean };

// Sign-in through Google, GitHub or GitLab, on the federated account port.
export type TSocialSignInService = {
  signIn(input: TSocialSignInInput): Promise<TSocialSignIn>;
};

const SOCIAL_PROVIDERS: Partial<
  Record<AuthMethod, { aliasType: UserAliasType; loginMethod: LoginMethod; disabledMessage: string }>
> = {
  [AuthMethod.GITHUB]: {
    aliasType: UserAliasType.GITHUB,
    loginMethod: LoginMethod.GITHUB,
    disabledMessage: "Login with Github is disabled by administrator."
  },
  [AuthMethod.GOOGLE]: {
    aliasType: UserAliasType.GOOGLE,
    loginMethod: LoginMethod.GOOGLE,
    disabledMessage: "Login with Google is disabled by administrator."
  },
  [AuthMethod.GITLAB]: {
    aliasType: UserAliasType.GITLAB,
    loginMethod: LoginMethod.GITLAB,
    disabledMessage: "Login with Gitlab is disabled by administrator."
  }
};

const ERROR_NAME = "Oauth 2 login";

const refused = (message: string) => new RuleViolationError({ message, name: ERROR_NAME });

export class SocialSignInService implements TSocialSignInService {
  constructor(
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly orgMembershipService: TOrgMembershipService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly organizationsService: TOrganizationsService,
    private readonly membershipService: TMembershipService,
    private readonly config: TSocialSignInConfig
  ) {}

  async signIn({
    email: assertedEmail,
    firstName,
    lastName,
    authMethod,
    callbackPort,
    orgSlug,
    providerUserId,
    isEmailVerifiedByProvider,
    ip,
    userAgent
  }: TSocialSignInInput): Promise<TSocialSignIn> {
    const provider = SOCIAL_PROVIDERS[authMethod];
    if (!provider) throw new RuleViolationError({ message: `Unsupported OAuth auth method: ${authMethod}` });
    const email = sanitizeEmail(assertedEmail);
    validateEmail(email);
    // A disposable address never creates or renames an account, and verifies only an account already on it.
    const isDisposableAddress = isDisposableEmail(email);

    const ref = { aliasType: provider.aliasType, externalId: providerUserId };
    const account = await this.federatedAccountService.findExternalAccount(ref, email);
    const { user } = account;

    // Captured before any write, to tell whether this sign-in completed the sign-up.
    const wasAcceptedBeforeLogin = Boolean(user?.isAccepted);
    // As complete-account tells them apart: an unaccepted user holding a pending invitation was invited.
    const wasInvited =
      !wasAcceptedBeforeLogin && user
        ? (await this.membershipService.listUserOrgMemberships(user.id)).some(
            (membership) => membership.status === OrgMembershipStatus.Invited
          )
        : false;

    const loginPolicy = await this.instanceConfigService.getLoginPolicy();
    if (!loginPolicy.allows(provider.loginMethod)) {
      // Existing org admins keep access, so disabling a login method can't lock an org out.
      const canBypass = user ? await this.isOrgAdmin(user.id) : false;
      if (!canBypass) throw refused(provider.disabledMessage);
    }

    let defaultOrgId: string | undefined;
    if (!user) {
      const signUpRefusal = (await this.instanceConfigService.getSignUpPolicy()).refusalFor(assertedEmail);
      if (signUpRefusal === SignUpRefusal.Closed) throw refused("Sign up disabled");
      if (signUpRefusal === SignUpRefusal.DomainNotAllowed) {
        throw refused(`Email with a domain (@${assertedEmail.split("@")[1]}) is not supported`);
      }
      if (isDisposableAddress) {
        throw refused(
          `Email address '${email}' is from a disposable email provider. Sign in with an account that uses a different email address.`
        );
      }
      const { defaultAuthOrgId } = loginPolicy;
      if (authMethod === AuthMethod.GITHUB && defaultAuthOrgId && !this.config.isCloud) {
        const defaultOrg = await this.organizationsService.findOrganization(defaultAuthOrgId);
        if (!defaultOrg) {
          throw new RuleViolationError({ message: `Failed to find default organization with ID ${defaultAuthOrgId}` });
        }
        defaultOrgId = defaultOrg.id;
      }
    }

    // Whether this sign-in may change the account it found (link the provider, take its name, move the address). Found
    // through an alias: only when the alias isn't stale and control of the address is proven now, by a verified alias
    // or the provider. A still-unverified alias isn't trusted on a matching address alone, since anyone can plant one
    // for someone else's address under their own provider id. Found by address: only when the provider verified it.
    const isTrustedForAccount = account.alias
      ? !account.isStale && (account.alias.isEmailVerified || isEmailVerifiedByProvider)
      : isEmailVerifiedByProvider;

    const resolution = await this.resolve(
      account.user?.id,
      {
        ref,
        expectedAliasId: account.alias?.id ?? null,
        email,
        firstName,
        lastName,
        mailboxTrust: isEmailVerifiedByProvider,
        newUser: {
          authMethods: [authMethod],
          providerVerified: { authMethod, isVerified: isEmailVerifiedByProvider }
        },
        newAlias: { orgId: defaultOrgId ?? null },
        fillMissingName: false,
        providerLink: {
          authMethod,
          isVerifiedByProvider: isEmailVerifiedByProvider,
          linkAccount: isTrustedForAccount,
          moveToAssertedEmail: isTrustedForAccount && !isDisposableAddress
        },
        skipWritesWhenStale: true
      },
      defaultOrgId
        ? {
            orgId: defaultOrgId,
            status: OrgMembershipStatus.Accepted,
            refuseInactive: false,
            seatCheck: null,
            inviteEmail: email
          }
        : undefined
    );

    let orgId = defaultOrgId ?? "";
    let orgName: string | undefined;
    if (!orgId && orgSlug) {
      const org = await this.organizationsService.findOrganizationBySlug(orgSlug);
      // Only an org the user actively belongs to, directly or through a group, is named in the session.
      if (
        org &&
        (
          await this.membershipService.findOrgsWithActiveMembership({
            actor: Actor.user(resolution.user.id),
            orgIds: [org.id]
          })
        ).has(org.id)
      ) {
        orgId = org.id;
        orgName = org.name;
      }
    }

    // Promotes a still-unverified alias only when the provider vouches for the address in this sign-in: the account's
    // own provider flag belongs to the account, not to this alias, and inheriting it would let a planted alias mint a
    // session as the account's owner. An already verified alias also heals an account that was never accepted.
    const isAliasVerified =
      isEmailVerifiedByProvider &&
      (!isDisposableAddress || sanitizeEmail(resolution.user.email || resolution.user.username) === email);

    const {
      user: signedIn,
      alias: _alias,
      ...session
    } = await this.federatedAccountService.signInWithExternalAccount({
      account: resolution,
      email,
      authMethod,
      organizationId: orgId || undefined,
      markVerified: isAliasVerified || Boolean(resolution.alias.isEmailVerified),
      requireAcceptedAccount: false,
      ip,
      userAgent,
      callbackPort
    });

    return {
      ...session,
      user: { ...signedIn, hashedPassword: null },
      didCompleteSignup: !wasAcceptedBeforeLogin && Boolean(signedIn.isAccepted),
      wasInvited,
      authMethod,
      orgId,
      orgName
    };
  }

  // A concurrent sign-in can create the same social alias first; when it belongs to the account this one found, carry
  // on with it rather than failing a sign-in that would have done the same.
  private async resolve(
    foundUserId: string | undefined,
    input: TResolveExternalAccountInput,
    admission: TAccountAdmission | undefined
  ): Promise<TExternalAccountResolution> {
    try {
      return await resolveAndAdmitExternalAccount(
        { federatedAccountService: this.federatedAccountService, orgMembershipService: this.orgMembershipService },
        input,
        admission
      );
    } catch (error) {
      if (!(error instanceof StateConflictError)) throw error;
      const raced = await this.federatedAccountService.findExternalAccount(input.ref, input.email);
      if (!raced.alias || !raced.user || !foundUserId || raced.alias.userId !== foundUserId) {
        throw refused("Unable to complete login; please retry.");
      }
      return { user: raced.user, alias: raced.alias, isNewUser: false, isStale: raced.isStale, audits: [] };
    }
  }

  private async isOrgAdmin(userId: string) {
    const organizations = await this.organizationsService.listUserOrganizations(userId);
    return organizations.some((organization) => organization.userRole === OrgMembershipRole.Admin);
  }
}
