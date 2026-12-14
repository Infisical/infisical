import { PermissionDeniedError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { SsoSessionIssuer } from "./sso-session-issuer";

export type TSignInSsoPolicyRecord = {
  rootOrgId: string;
  authEnforced: boolean;
  googleSsoAuthEnforced: boolean;
  bypassOrgAuthEnabled: boolean;
};

// What a root org's SSO enforcement makes of a user selecting it: whether Google SSO lets the sign-in through and
// whether it is a break-glass sign-in the admins are told about. Organizations' SsoPolicy refuses sessions; this
// judges the selection that follows.
export class SignInSsoPolicy {
  private constructor(
    private readonly rootOrgId: string,
    private readonly authEnforced: boolean,
    private readonly googleSsoAuthEnforced: boolean,
    private readonly bypassOrgAuthEnabled: boolean
  ) {}

  static restore({ rootOrgId, authEnforced, googleSsoAuthEnforced, bypassOrgAuthEnabled }: TSignInSsoPolicyRecord) {
    return new SignInSsoPolicy(rootOrgId, authEnforced, googleSsoAuthEnforced, bypassOrgAuthEnabled);
  }

  // Whether the sign-in gets through Google SSO enforcement only if the user may bypass it, so the caller looks the
  // bypass right up only then.
  needsGoogleSsoBypass(authMethod: AuthMethod): boolean {
    return this.isOutsideGoogleSso(authMethod) && this.bypassOrgAuthEnabled;
  }

  assertGoogleSsoSatisfied({ authMethod, canBypass }: { authMethod: AuthMethod; canBypass: boolean }): void {
    if (this.isOutsideGoogleSso(authMethod) && !(this.bypassOrgAuthEnabled && canBypass)) {
      throw new PermissionDeniedError({
        message: "Google SSO is enforced for this organization. Please use Google SSO to login."
      });
    }
  }

  // Break glass: not this org's own SAML, OIDC or LDAP session, nor Google, while one of them is enforced. Only asked
  // once the sign-in got through, so getting here past enforcement means the user used their bypass.
  isBreakGlass({ authMethod, issuingRootOrgId }: { authMethod: AuthMethod; issuingRootOrgId?: string }): boolean {
    if (!this.bypassOrgAuthEnabled || authMethod === AuthMethod.GOOGLE) return false;
    const bypassesOrgSso =
      this.authEnforced && !SsoSessionIssuer.isIssuedByOrg({ authMethod, issuingRootOrgId, rootOrgId: this.rootOrgId });
    return bypassesOrgSso || this.googleSsoAuthEnforced;
  }

  private isOutsideGoogleSso(authMethod: AuthMethod): boolean {
    return this.googleSsoAuthEnforced && authMethod !== AuthMethod.GOOGLE;
  }
}
