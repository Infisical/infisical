import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { LoginMethod, LoginPolicy, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Organization, TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import {
  EmailAddress,
  TExternalAccount,
  TFederatedAccountService,
  UserAliasType
} from "@app/domains/platform/user-accounts/ce/module";
import { validateEmail } from "@app/lib/validator/validate-email";

import { TOrgSsoSettingsStore } from "../../../ce/services/dependencies";
import { TVerifiedEmailDomains } from "../dependencies";

export type TSsoSignInDeps = {
  instanceConfigService: TInstanceConfigService;
  verifiedEmailDomains: Pick<TVerifiedEmailDomains, "isEmailDomainOwnedBy">;
  federatedAccountService: TFederatedAccountService;
  organizationsService: TOrganizationsService;
  orgSsoSettingsStore: Pick<TOrgSsoSettingsStore, "findByOrgId">;
};

export type TSsoSignInStart = {
  loginPolicy: LoginPolicy;
  ref: { aliasType: UserAliasType; externalId: string; orgId: string };
  sanitizedEmail: string;
  account: TExternalAccount;
  organization: Organization;
  isIdpAuthoritative: boolean;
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

// What every SSO sign-in checks before it admits the account: the instance allows the method, the asserted address is on
// a domain the org verified, and the org exists. Finds the account the identity or the address names.
export const beginSsoSignIn = async (
  deps: TSsoSignInDeps,
  {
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
  }
): Promise<TSsoSignInStart> => {
  const loginPolicy = await deps.instanceConfigService.getLoginPolicy();
  if (!loginPolicy.allows(loginMethod)) throw new PermissionDeniedError({ message: disabledMessage });

  const domainOwned = await assertEmailDomainOwned(deps.verifiedEmailDomains, { email, orgId });
  const sanitizedEmail = EmailAddress.normalize(email);
  validateEmail(sanitizedEmail);

  const ref = { aliasType, externalId, orgId };
  const account = await deps.federatedAccountService.findExternalAccount(ref, sanitizedEmail);

  const [organization, ssoSettings] = await Promise.all([
    deps.organizationsService.findRootOrganization(orgId),
    deps.orgSsoSettingsStore.findByOrgId(orgId)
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
    isIdpAuthoritative: isIdpAuthoritativeForDomain({ isAuthEnforced: ssoSettings.isSsoEnforced, domainOwned })
  };
};

// The existing user's stored address must be on the org's domains too, so an alias can't carry the sign-in into an
// account another org's domain owns.
export const assertAccountDomainOwned = async (
  verifiedEmailDomains: Pick<TVerifiedEmailDomains, "isEmailDomainOwnedBy">,
  account: TExternalAccount,
  orgId: string
): Promise<void> => {
  if (account.alias && account.user) {
    await assertEmailDomainOwned(verifiedEmailDomains, { email: account.user.username, orgId });
  }
};
