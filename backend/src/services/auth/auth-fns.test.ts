import { LoginMethod, LoginPolicy } from "@app/domains/platform/instance-config-core/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";

import {
  assertOAuthLoginMethodEnabled,
  isOAuthLoginMethodDisabled,
  isSsoAuthMethod,
  isSsoSessionIssuedByOrg
} from "./auth-fns";

const loginPolicy = (enabledLoginMethods: LoginMethod[] | null) => LoginPolicy.restore({ enabledLoginMethods });

describe("OAuth login method policy", () => {
  test.each([
    [AuthMethod.GOOGLE, LoginMethod.GOOGLE],
    [AuthMethod.GITHUB, LoginMethod.GITHUB],
    [AuthMethod.GITLAB, LoginMethod.GITLAB]
  ] as const)("allows %s when it is enabled", (authMethod, loginMethod) => {
    expect(isOAuthLoginMethodDisabled(authMethod, loginPolicy([loginMethod]))).toBe(false);
    expect(() => assertOAuthLoginMethodEnabled({ authMethod, loginPolicy: loginPolicy([loginMethod]) })).not.toThrow();
  });

  test.each([AuthMethod.GOOGLE, AuthMethod.GITHUB, AuthMethod.GITLAB] as const)(
    "rejects disabled %s login before a user exists",
    (authMethod) => {
      expect(isOAuthLoginMethodDisabled(authMethod, loginPolicy([LoginMethod.EMAIL]))).toBe(true);
      expect(() =>
        assertOAuthLoginMethodEnabled({ authMethod, loginPolicy: loginPolicy([LoginMethod.EMAIL]) })
      ).toThrow(/disabled by administrator/);
    }
  );

  test("preserves the existing organization-admin lockout bypass", () => {
    expect(() =>
      assertOAuthLoginMethodEnabled({
        authMethod: AuthMethod.GOOGLE,
        loginPolicy: loginPolicy([LoginMethod.EMAIL]),
        canBypass: true
      })
    ).not.toThrow();
  });

  test("treats an unset allowlist as all methods enabled", () => {
    expect(() =>
      assertOAuthLoginMethodEnabled({ authMethod: AuthMethod.GOOGLE, loginPolicy: loginPolicy(null) })
    ).not.toThrow();
  });
});

describe("isSsoSessionIssuedByOrg", () => {
  const rootOrgId = "org-a";

  test.each([
    AuthMethod.OKTA_SAML,
    AuthMethod.AZURE_SAML,
    AuthMethod.KEYCLOAK_SAML,
    AuthMethod.OIDC,
    AuthMethod.LDAP
  ] as const)("accepts a %s session this org's IdP issued", (authMethod) => {
    expect(isSsoAuthMethod(authMethod)).toBe(true);
    expect(isSsoSessionIssuedByOrg({ authMethod, issuingRootOrgId: rootOrgId, rootOrgId })).toBe(true);
  });

  test.each([AuthMethod.OKTA_SAML, AuthMethod.OIDC, AuthMethod.LDAP] as const)(
    "refuses a %s session another org's IdP issued",
    (authMethod) => {
      expect(isSsoSessionIssuedByOrg({ authMethod, issuingRootOrgId: "org-b", rootOrgId })).toBe(false);
    }
  );

  test("takes a token issued before the claim existed at its method", () => {
    expect(isSsoSessionIssuedByOrg({ authMethod: AuthMethod.OKTA_SAML, rootOrgId })).toBe(true);
  });

  test.each([AuthMethod.EMAIL, AuthMethod.GOOGLE, AuthMethod.GITHUB, AuthMethod.GITLAB] as const)(
    "never counts an own-credential %s session as the org's SSO",
    (authMethod) => {
      expect(isSsoAuthMethod(authMethod)).toBe(false);
      expect(isSsoSessionIssuedByOrg({ authMethod, issuingRootOrgId: rootOrgId, rootOrgId })).toBe(false);
    }
  );
});
