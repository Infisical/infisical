import { PermissionDeniedError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { SignInSsoPolicy } from "./sign-in-sso-policy";

const policy = (
  overrides: Partial<{ authEnforced: boolean; googleSsoAuthEnforced: boolean; bypassOrgAuthEnabled: boolean }> = {}
) =>
  SignInSsoPolicy.restore({
    rootOrgId: "root-org",
    authEnforced: false,
    googleSsoAuthEnforced: false,
    bypassOrgAuthEnabled: false,
    ...overrides
  });

describe("SignInSsoPolicy.assertGoogleSsoSatisfied", () => {
  test("should let a Google sign-in through and anything while Google SSO is not enforced", () => {
    expect(() =>
      policy({ googleSsoAuthEnforced: true }).assertGoogleSsoSatisfied({
        authMethod: AuthMethod.GOOGLE,
        canBypass: false
      })
    ).not.toThrow();
    expect(() => policy().assertGoogleSsoSatisfied({ authMethod: AuthMethod.EMAIL, canBypass: false })).not.toThrow();
  });

  test("should refuse another method unless the org allows bypass and the user may use it", () => {
    const refusal = new PermissionDeniedError({
      message: "Google SSO is enforced for this organization. Please use Google SSO to login."
    });
    const enforced = { googleSsoAuthEnforced: true };

    expect(() => policy(enforced).assertGoogleSsoSatisfied({ authMethod: AuthMethod.EMAIL, canBypass: true })).toThrow(
      refusal
    );
    expect(() =>
      policy({ ...enforced, bypassOrgAuthEnabled: true }).assertGoogleSsoSatisfied({
        authMethod: AuthMethod.EMAIL,
        canBypass: false
      })
    ).toThrow(refusal);
    expect(() =>
      policy({ ...enforced, bypassOrgAuthEnabled: true }).assertGoogleSsoSatisfied({
        authMethod: AuthMethod.EMAIL,
        canBypass: true
      })
    ).not.toThrow();
  });
});

describe("SignInSsoPolicy.needsGoogleSsoBypass", () => {
  test("should ask for the bypass right only when Google SSO is enforced, bypass is on and the method is not Google", () => {
    const bypassable = policy({ googleSsoAuthEnforced: true, bypassOrgAuthEnabled: true });

    expect(bypassable.needsGoogleSsoBypass(AuthMethod.EMAIL)).toBe(true);
    expect(bypassable.needsGoogleSsoBypass(AuthMethod.GOOGLE)).toBe(false);
    expect(policy({ googleSsoAuthEnforced: true }).needsGoogleSsoBypass(AuthMethod.EMAIL)).toBe(false);
  });
});

describe("SignInSsoPolicy.isBreakGlass", () => {
  test("should flag a non-SSO sign-in into an org that enforces SSO and allows bypass", () => {
    const enforced = policy({ authEnforced: true, bypassOrgAuthEnabled: true });

    expect(enforced.isBreakGlass({ authMethod: AuthMethod.EMAIL })).toBe(true);
    expect(enforced.isBreakGlass({ authMethod: AuthMethod.OIDC, issuingRootOrgId: "other-root-org" })).toBe(true);
  });

  test("should not flag the org's own SSO session, a Google session, or an org without bypass", () => {
    const enforced = policy({ authEnforced: true, bypassOrgAuthEnabled: true });

    expect(enforced.isBreakGlass({ authMethod: AuthMethod.OIDC, issuingRootOrgId: "root-org" })).toBe(false);
    expect(enforced.isBreakGlass({ authMethod: AuthMethod.OKTA_SAML })).toBe(false);
    expect(enforced.isBreakGlass({ authMethod: AuthMethod.GOOGLE })).toBe(false);
    expect(policy({ authEnforced: true }).isBreakGlass({ authMethod: AuthMethod.EMAIL })).toBe(false);
  });

  test("should flag a non-Google sign-in into an org that enforces Google SSO and allows bypass", () => {
    const enforced = policy({ googleSsoAuthEnforced: true, bypassOrgAuthEnabled: true });

    expect(enforced.isBreakGlass({ authMethod: AuthMethod.OIDC, issuingRootOrgId: "root-org" })).toBe(true);
    expect(enforced.isBreakGlass({ authMethod: AuthMethod.GOOGLE })).toBe(false);
  });
});
