import { OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { LoginMethod, LoginPolicy, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  Organization,
  TOrganizationsService,
  TOrgUserMembershipService
} from "@app/domains/platform/organizations/ce/module";
import {
  EmailAddress,
  TExternalAccount,
  TExternalAccountResolution,
  TFederatedAccountService,
  TProviderSession,
  TSignInAudit,
  UserAliasType,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";
import { validateEmail } from "@app/lib/validator/validate-email";

import { TOrgSsoSettingsStore } from "../../../ce/services/dependencies";
import { resolveAndAdmitExternalAccount } from "../../../ce/services/helpers/account-admission";
import { TVerifiedEmailDomains } from "../dependencies";

export type TSsoSignInStart = {
  loginPolicy: LoginPolicy;
  ref: { aliasType: UserAliasType; externalId: string; orgId: string };
  sanitizedEmail: string;
  account: TExternalAccount;
  organization: Organization;
  isIdpAuthoritative: boolean;
  trustsSsoEmails: boolean;
};

type TSignInWithExternalAccountInput = Parameters<TFederatedAccountService["signInWithExternalAccount"]>[0];

// A step a provider runs between admitting the account and issuing the session. Audits it adds to `audits` are
// reported even when a later step fails.
type TSsoSignInStep = (input: { resolution: TExternalAccountResolution; audits: TSignInAudit[] }) => Promise<void>;

export type TSsoSignInCompletion = {
  firstName: string;
  lastName?: string;
  // Whether a new account and alias are verified at once.
  mailboxTrust: boolean;
  newAlias: { orgId: string; username?: string };
  adoptPlaceholder?: { orgId: string; rootOrgId: string };
  inviteEmail: string | undefined;
  // The org membership's attributes; undefined leaves them alone.
  attributes?: { key: string; value: string }[];
  beforeSeatSync?: TSsoSignInStep;
  afterSeatSync?: TSsoSignInStep;
  session: Pick<
    TSignInWithExternalAccountInput,
    "authMethod" | "markVerified" | "verificationMailFailure" | "ip" | "userAgent" | "callbackPort" | "idpMfa"
  >;
};

export type TSsoSignedIn = {
  resolution: TExternalAccountResolution;
  user: Awaited<ReturnType<TFederatedAccountService["signInWithExternalAccount"]>>["user"];
  session: TProviderSession;
};

// SSO sign-in admits only addresses on a domain the org verified, so an identity provider can't sign a user into an
// org by asserting an address the org does not own. Resolves to true, the proof isIdpAuthoritativeForDomain takes.
export const assertEmailDomainOwned = async (
  verifiedEmailDomains: Pick<TVerifiedEmailDomains, "isEmailDomainOwnedBy">,
  { email, orgId }: { email: string; orgId: string }
): Promise<true> => {
  if (!email.split("@")[1]) throw new RuleViolationError({ message: "Invalid email address" });
  if (!(await verifiedEmailDomains.isEmailDomainOwnedBy({ email, orgId }))) {
    throw new RuleViolationError({
      message:
        "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance."
    });
  }
  return true;
};

// The IdP is authoritative, and the separate email-verification step is skipped, only when the org enforces SSO and
// owns the asserted domain. Enforcement alone would promote an alias for any address the IdP asserts; ownership is what
// makes the assertion proof of the mailbox.
export const isIdpAuthoritativeForDomain = ({
  isAuthEnforced,
  domainOwned
}: {
  isAuthEnforced?: boolean | null;
  domainOwned?: boolean | null;
}): boolean => Boolean(isAuthEnforced) && Boolean(domainOwned);

// The sign-in pipeline SAML, OIDC and LDAP share, in two halves around the provider's own reads. `begin` checks the
// instance allows the method, the asserted address is on a domain the org verified and the org exists, and finds the
// account the identity or the address names. `complete` admits the account to the org, runs the provider's steps around
// the seat sync and issues the session.
export class SsoSignInFlow {
  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly verifiedEmailDomains: Pick<TVerifiedEmailDomains, "isEmailDomainOwnedBy">,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoSettingsStore: Pick<TOrgSsoSettingsStore, "findByOrgId">,
    private readonly orgUserMembershipService: TOrgUserMembershipService,
    private readonly usageMeteringService: TUsageMeteringService,
    private readonly config: { isCloud: boolean }
  ) {}

  async begin({
    loginMethod,
    disabledMessage,
    aliasType,
    externalId,
    email,
    orgId
  }: {
    loginMethod: LoginMethod;
    disabledMessage: string;
    aliasType: UserAliasType;
    externalId: string;
    email: string;
    orgId: string;
  }): Promise<TSsoSignInStart> {
    const loginPolicy = await this.instanceConfigService.getLoginPolicy();
    if (!loginPolicy.allows(loginMethod)) throw new PermissionDeniedError({ message: disabledMessage });

    const domainOwned = await assertEmailDomainOwned(this.verifiedEmailDomains, { email, orgId });
    const sanitizedEmail = EmailAddress.normalize(email);
    validateEmail(sanitizedEmail);

    const ref = { aliasType, externalId, orgId };
    const account = await this.federatedAccountService.findExternalAccount(ref, sanitizedEmail);

    const [organization, ssoSettings] = await Promise.all([
      this.organizationsService.findRootOrganization(orgId),
      this.orgSsoSettingsStore.findByOrgId(orgId)
    ]);
    if (!organization || !ssoSettings) {
      throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
    }

    return {
      loginPolicy,
      ref,
      sanitizedEmail,
      account,
      organization,
      isIdpAuthoritative: isIdpAuthoritativeForDomain({ isAuthEnforced: ssoSettings.isSsoEnforced, domainOwned }),
      trustsSsoEmails: ssoSettings.trustsSsoEmails(!this.config.isCloud)
    };
  }

  async complete(
    { ref, sanitizedEmail, account, organization, isIdpAuthoritative }: TSsoSignInStart,
    {
      firstName,
      lastName,
      mailboxTrust,
      newAlias,
      adoptPlaceholder,
      inviteEmail,
      attributes,
      beforeSeatSync,
      afterSeatSync,
      session: sessionInput
    }: TSsoSignInCompletion
  ): Promise<TSsoSignedIn> {
    const { orgId } = ref;
    // The existing user's stored address must be on the org's domains too, so an alias can't carry the sign-in into an
    // account another org's domain owns.
    if (account.alias && account.user) {
      await assertEmailDomainOwned(this.verifiedEmailDomains, { email: account.user.username, orgId });
    }

    // A stale, still-unverified alias may point at another user's account, so the port writes nothing to it and the
    // provider's group sync skips it until the IdP proves control of it (the email-verification fallback issues no
    // session).
    const resolution = await resolveAndAdmitExternalAccount(
      {
        federatedAccountService: this.federatedAccountService,
        orgUserMembershipService: this.orgUserMembershipService
      },
      {
        ref,
        expectedAliasId: account.alias?.id ?? null,
        email: sanitizedEmail,
        firstName,
        lastName,
        mailboxTrust,
        newUser: { authMethods: [] },
        newAlias,
        fillMissingName: true,
        ...(adoptPlaceholder ? { adoptPlaceholder } : {}),
        skipWritesWhenStale: true
      },
      {
        orgId,
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheck: ref.aliasType,
        inviteEmail,
        attributes
      }
    );

    const audits: TSignInAudit[] = [...resolution.audits];
    try {
      await beforeSeatSync?.({ resolution, audits });
      await this.usageMeteringService.syncSeats(organization.id);
      await afterSeatSync?.({ resolution, audits });

      // The IdP is authoritative for identity in an org that enforces SSO, so a mailbox or name changed there is carried
      // onto the account rather than left to go stale.
      const {
        user,
        alias: _alias,
        ...session
      } = await this.federatedAccountService.signInWithExternalAccount({
        ...sessionInput,
        account: resolution,
        email: sanitizedEmail,
        organizationId: organization.id,
        profileSync: isIdpAuthoritative ? { orgId, firstName, lastName } : undefined,
        requireAcceptedAccount: true
      });

      return { resolution, user, session: { ...session, audits: [...audits, ...session.audits] } };
    } catch (error) {
      throw withSignInAudits(error, audits);
    }
  }
}
