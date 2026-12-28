import { describe, expect, test } from "vitest";

import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";

import { SsoMfaTrust, MfaPolicy, RECOVERY_CODE_MFA_ASSURANCE } from "./mfa-policy";

describe("MfaPolicy.isProofAccepted", () => {
  test("accepts only a factor the action would itself challenge", () => {
    expect(MfaPolicy.isProofAccepted(MfaMethod.TOTP, [MfaMethod.TOTP])).toBe(true);
    expect(MfaPolicy.isProofAccepted(MfaMethod.EMAIL, [MfaMethod.TOTP, MfaMethod.EMAIL])).toBe(true);
    expect(MfaPolicy.isProofAccepted(MfaMethod.EMAIL, [MfaMethod.TOTP])).toBe(false);
    expect(MfaPolicy.isProofAccepted(MfaMethod.WEBAUTHN, [MfaMethod.TOTP])).toBe(false);
  });

  test("a recovery-code login is accepted everywhere", () => {
    expect(MfaPolicy.isProofAccepted(RECOVERY_CODE_MFA_ASSURANCE, [MfaMethod.WEBAUTHN])).toBe(true);
  });

  test("a missing or unknown marker is never accepted", () => {
    expect(MfaPolicy.isProofAccepted(null, [MfaMethod.EMAIL])).toBe(false);
    expect(MfaPolicy.isProofAccepted(undefined, [MfaMethod.EMAIL])).toBe(false);
    expect(MfaPolicy.isProofAccepted("1", [MfaMethod.EMAIL])).toBe(false);
  });
});

describe("MfaPolicy.trustsIdp", () => {
  const org = { id: "org-a", enforceMfa: true, ssoMfaTrust: SsoMfaTrust.Signal };

  test.each([AuthMethod.OKTA_SAML, AuthMethod.AZURE_SAML, AuthMethod.OIDC] as const)(
    "trusts a signalled %s login when the org trusts the signal",
    (authMethod) => {
      expect(MfaPolicy.forOrg(org).trustsIdp({ authMethod, idpMfaOrgId: org.id })).toBe(true);
    }
  );

  test("never trusts a login that carried no signal", () => {
    expect(MfaPolicy.forOrg(org).trustsIdp({ authMethod: AuthMethod.OKTA_SAML })).toBe(false);
  });

  test("never trusts a signal produced by another organization's IdP", () => {
    expect(MfaPolicy.forOrg(org).trustsIdp({ authMethod: AuthMethod.OIDC, idpMfaOrgId: "org-b" })).toBe(false);
  });

  test("has nothing to waive while the org does not enforce MFA", () => {
    expect(
      MfaPolicy.forOrg({ ...org, enforceMfa: false }).trustsIdp({ authMethod: AuthMethod.OIDC, idpMfaOrgId: org.id })
    ).toBe(false);
  });

  test.each([AuthMethod.EMAIL, AuthMethod.GOOGLE, AuthMethod.GITHUB, AuthMethod.LDAP] as const)(
    "never trusts a %s login, so break-glass accounts keep the Infisical challenge",
    (authMethod) => {
      expect(MfaPolicy.forOrg(org).trustsIdp({ authMethod, idpMfaOrgId: org.id })).toBe(false);
    }
  );

  test.each([SsoMfaTrust.None, undefined, null, "delegate"])("ignores the signal when the setting is %s", (mode) => {
    expect(
      MfaPolicy.forOrg({ ...org, ssoMfaTrust: mode }).trustsIdp({ authMethod: AuthMethod.OIDC, idpMfaOrgId: org.id })
    ).toBe(false);
  });
});

describe("MfaPolicy.isRequiredFor", () => {
  test.each([
    [true, false, true],
    [false, true, true],
    [false, false, false]
  ])("org enforces %s, user enabled %s: required %s", (enforceMfa, isMfaEnabled, expected) => {
    expect(MfaPolicy.forOrg({ enforceMfa }).isRequiredFor({ isMfaEnabled })).toBe(expected);
  });

  test("an org without settings requires nothing of a user who has not enabled MFA", () => {
    expect(MfaPolicy.forOrg(null).isRequiredFor({})).toBe(false);
  });
});

describe("MfaPolicy.satisfiedBy", () => {
  const org = { id: "org-a", enforceMfa: true, ssoMfaTrust: SsoMfaTrust.Signal };

  test("should say MFA was not required when neither the org nor the user asks for it", () => {
    expect(MfaPolicy.forOrg(null).satisfiedBy({ user: {}, authMethod: AuthMethod.EMAIL })).toBe("not-required");
  });

  test("should credit the IdP when the org trusts its signal for this org", () => {
    expect(MfaPolicy.forOrg(org).satisfiedBy({ user: {}, authMethod: AuthMethod.OIDC, idpMfaOrgId: org.id })).toBe(
      "idp"
    );
  });

  test("should credit Infisical when MFA is required and the IdP does not stand in", () => {
    expect(MfaPolicy.forOrg(org).satisfiedBy({ user: {}, authMethod: AuthMethod.EMAIL })).toBe("infisical");
    expect(MfaPolicy.forOrg(null).satisfiedBy({ user: { isMfaEnabled: true }, authMethod: AuthMethod.OIDC })).toBe(
      "infisical"
    );
  });
});

describe("MfaPolicy.requiresChallenge", () => {
  const enforcing = MfaPolicy.forOrg({
    id: "org-a",
    enforceMfa: true,
    allowedMfaMethods: [MfaMethod.TOTP],
    ssoMfaTrust: SsoMfaTrust.Signal
  });
  const user = { isMfaEnabled: false };

  test("asks a session that proved no MFA", () => {
    expect(enforcing.requiresChallenge({ user, authMethod: AuthMethod.EMAIL })).toBe(true);
  });

  test("lets through a session that proved a method the org allows", () => {
    expect(
      enforcing.requiresChallenge({
        user,
        authMethod: AuthMethod.EMAIL,
        isMfaVerified: true,
        mfaMethod: MfaMethod.TOTP
      })
    ).toBe(false);
  });

  test("asks again when the proved method is not one the org allows", () => {
    expect(
      enforcing.requiresChallenge({
        user,
        authMethod: AuthMethod.EMAIL,
        isMfaVerified: true,
        mfaMethod: MfaMethod.EMAIL
      })
    ).toBe(true);
  });

  test("asks again when the session moves into another org", () => {
    expect(
      enforcing.requiresChallenge({
        user,
        authMethod: AuthMethod.EMAIL,
        isMfaVerified: true,
        mfaMethod: MfaMethod.TOTP,
        hasOrgChanged: true
      })
    ).toBe(true);
  });

  test("lets the IdP's signalled MFA stand in for the challenge", () => {
    expect(enforcing.requiresChallenge({ user, authMethod: AuthMethod.OIDC, idpMfaOrgId: "org-a" })).toBe(false);
  });

  test("asks nothing when neither the org nor the user requires MFA", () => {
    expect(MfaPolicy.forOrg(null).requiresChallenge({ user, authMethod: AuthMethod.EMAIL })).toBe(false);
  });
});

describe("MfaPolicy.allowedMethods", () => {
  test.each([null, undefined, []])("an org that never picked a method allows email only (%s)", (allowedMfaMethods) => {
    expect(MfaPolicy.forOrg({ allowedMfaMethods }).allowedMethods).toEqual([MfaMethod.EMAIL]);
  });

  test("returns the methods strongest first, whatever order they were stored in", () => {
    expect(
      MfaPolicy.forOrg({ allowedMfaMethods: [MfaMethod.EMAIL, MfaMethod.TOTP, MfaMethod.WEBAUTHN] }).allowedMethods
    ).toEqual([MfaMethod.WEBAUTHN, MfaMethod.TOTP, MfaMethod.EMAIL]);
  });

  test("drops values that are not MFA methods", () => {
    expect(MfaPolicy.forOrg({ allowedMfaMethods: ["sms", MfaMethod.TOTP] }).allowedMethods).toEqual([MfaMethod.TOTP]);
    expect(MfaPolicy.forOrg({ allowedMfaMethods: ["sms"] }).allowedMethods).toEqual([MfaMethod.EMAIL]);
  });
});

describe("MfaPolicy.allowedMethodsFor", () => {
  test("an enforcing org's list applies, whatever the user prefers", () => {
    expect(
      MfaPolicy.forOrg({ enforceMfa: true, allowedMfaMethods: [MfaMethod.TOTP, MfaMethod.WEBAUTHN] }).allowedMethodsFor(
        {
          selectedMfaMethod: MfaMethod.EMAIL
        }
      )
    ).toEqual([MfaMethod.WEBAUTHN, MfaMethod.TOTP]);
  });

  test("an org that does not enforce leaves the user's own preference as the only method", () => {
    expect(
      MfaPolicy.forOrg({ enforceMfa: false, allowedMfaMethods: [MfaMethod.WEBAUTHN] }).allowedMethodsFor({
        selectedMfaMethod: MfaMethod.TOTP
      })
    ).toEqual([MfaMethod.TOTP]);
  });

  test("a user with no preference falls back to email when the org does not enforce", () => {
    expect(MfaPolicy.forOrg({ enforceMfa: false }).allowedMethodsFor({})).toEqual([MfaMethod.EMAIL]);
  });
});

describe("MfaPolicy.resolveChallenge", () => {
  const allowedMethods = [MfaMethod.WEBAUTHN, MfaMethod.TOTP];

  test("challenges the preferred method when it is allowed and set up", () => {
    expect(
      MfaPolicy.resolveChallenge({
        allowedMethods,
        enrolledMethods: [MfaMethod.WEBAUTHN, MfaMethod.TOTP, MfaMethod.EMAIL],
        preferredMethod: MfaMethod.TOTP
      })
    ).toEqual({ usableMethods: [MfaMethod.WEBAUTHN, MfaMethod.TOTP], challengeMethod: MfaMethod.TOTP });
  });

  test("falls back to the strongest usable method when the preference is not allowed", () => {
    expect(
      MfaPolicy.resolveChallenge({
        allowedMethods,
        enrolledMethods: [MfaMethod.WEBAUTHN, MfaMethod.TOTP, MfaMethod.EMAIL],
        preferredMethod: MfaMethod.EMAIL
      })
    ).toEqual({ usableMethods: [MfaMethod.WEBAUTHN, MfaMethod.TOTP], challengeMethod: MfaMethod.WEBAUTHN });
  });

  test("falls back when the preferred method is allowed but not set up", () => {
    expect(
      MfaPolicy.resolveChallenge({
        allowedMethods,
        enrolledMethods: [MfaMethod.TOTP],
        preferredMethod: MfaMethod.WEBAUTHN
      })
    ).toEqual({ usableMethods: [MfaMethod.TOTP], challengeMethod: MfaMethod.TOTP });
  });

  test("returns no challenge when nothing allowed is set up, so the user enrolls one", () => {
    expect(
      MfaPolicy.resolveChallenge({
        allowedMethods,
        enrolledMethods: [MfaMethod.EMAIL],
        preferredMethod: MfaMethod.EMAIL
      })
    ).toEqual({ usableMethods: [], challengeMethod: null });
  });

  test("email counts only when it is set up", () => {
    expect(MfaPolicy.resolveChallenge({ allowedMethods: [MfaMethod.EMAIL], enrolledMethods: [] })).toEqual({
      usableMethods: [],
      challengeMethod: null
    });
  });
});
