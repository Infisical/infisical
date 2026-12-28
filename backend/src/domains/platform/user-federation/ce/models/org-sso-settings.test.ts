import { RuleViolationError } from "@app/domains/lib/errors";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";
import { SsoProvider } from "@app/lib/types";

import { OrgSsoSettings, TOrgSsoSettingsRecord } from "./org-sso-settings";

const used = new Date("2026-01-01T00:00:00Z");

const settings = (overrides: Partial<TOrgSsoSettingsRecord> = {}) =>
  OrgSsoSettings.restore({
    orgId: "org-1",
    authEnforced: false,
    scimEnabled: false,
    googleSsoAuthEnforced: false,
    googleSsoAuthLastUsed: null,
    bypassOrgAuthEnabled: false,
    ssoMfaTrust: SsoMfaTrust.None,
    trustSsoEmails: false,
    ...overrides
  });

describe("OrgSsoSettings", () => {
  describe("changeSignInSettings", () => {
    test("should enforce SSO once the active LDAP config has been signed in through", () => {
      // Setup
      const orgSettings = settings();

      // Action
      orgSettings.changeSignInSettings({ authEnforced: true }, [{ method: SsoProvider.Ldap, lastUsed: used }]);

      // Assert
      expect(orgSettings.isSsoEnforced).toBe(true);
    });

    test("should enforce SSO once the active SAML config has been signed in through", () => {
      // Setup
      const orgSettings = settings();

      // Action
      orgSettings.changeSignInSettings(
        { authEnforced: true, bypassOrgAuthEnabled: true, ssoMfaTrust: SsoMfaTrust.Signal },
        [{ method: SsoProvider.Saml, lastUsed: used }]
      );

      // Assert
      expect(orgSettings.isSsoEnforced).toBe(true);
      expect(orgSettings.allowsAdminBypass).toBe(true);
      expect(orgSettings.ssoMfaTrust).toBe(SsoMfaTrust.Signal);
    });

    test.each([
      [
        "no active SSO config",
        [],
        "Cannot enforce SSO because the organization has no active SAML, OIDC or LDAP configuration."
      ],
      [
        "an LDAP config never signed in through",
        [{ method: SsoProvider.Ldap, lastUsed: null }],
        "To apply the new LDAP auth enforcement, please log in via LDAP at least once. This step is required to enforce LDAP-based authentication."
      ],
      [
        "a SAML config never signed in through",
        [{ method: SsoProvider.Saml, lastUsed: null }],
        "To apply the new SAML auth enforcement, please log in via SAML at least once. This step is required to enforce SAML-based authentication."
      ],
      [
        "an OIDC config never signed in through",
        [{ method: SsoProvider.Oidc, lastUsed: null }],
        "To apply the new OIDC auth enforcement, please log in via OIDC at least once. This step is required to enforce OIDC-based authentication."
      ]
    ])("should refuse to enforce SSO with %s", (_case, activeMethods, message) => {
      // Setup
      const orgSettings = settings();

      // Action
      const enforce = () => orgSettings.changeSignInSettings({ authEnforced: true }, activeMethods);

      // Assert
      expect(enforce).toThrow(RuleViolationError);
      expect(enforce).toThrow(message);
      expect(orgSettings.isSsoEnforced).toBe(false);
    });

    test("should refuse SSO and Google SSO enforcement together, even when one is already on", () => {
      // Setup
      const orgSettings = settings({ googleSsoAuthEnforced: true, googleSsoAuthLastUsed: used });

      // Action
      const enforce = () =>
        orgSettings.changeSignInSettings({ authEnforced: true }, [{ method: SsoProvider.Saml, lastUsed: used }]);

      // Assert
      expect(enforce).toThrow("SSO enforcement and Google SSO enforcement cannot be enabled at the same time.");
    });

    test("should let a change that enforces neither through while both are already on", () => {
      // Setup
      const orgSettings = settings({ authEnforced: true, googleSsoAuthEnforced: true });

      // Action
      orgSettings.changeSignInSettings({ bypassOrgAuthEnabled: true }, []);

      // Assert
      expect(orgSettings.allowsAdminBypass).toBe(true);
    });

    test.each([
      [SsoProvider.Saml, "while SAML SSO is configured. Disable SAML SSO"],
      [SsoProvider.Oidc, "while OIDC SSO is configured. Disable OIDC SSO"],
      [SsoProvider.Ldap, "while LDAP SSO is configured. Disable LDAP SSO"]
    ])("should refuse Google SSO enforcement while %s is active", (method, message) => {
      // Setup
      const orgSettings = settings({ googleSsoAuthLastUsed: used });

      // Action
      const enforce = () =>
        orgSettings.changeSignInSettings({ googleSsoAuthEnforced: true }, [{ method, lastUsed: used }]);

      // Assert
      expect(enforce).toThrow(message);
    });

    test("should refuse Google SSO enforcement before anyone signed in with Google, and allow it after", () => {
      // Setup
      const unused = settings();
      const usedOnce = settings({ googleSsoAuthLastUsed: used });

      // Action
      const enforceUnused = () => unused.changeSignInSettings({ googleSsoAuthEnforced: true }, []);
      usedOnce.changeSignInSettings({ googleSsoAuthEnforced: true }, []);

      // Assert
      expect(enforceUnused).toThrow("because Google SSO has not been used yet");
      expect(usedOnce.isGoogleSsoEnforced).toBe(true);
    });

    test("should turn trusting the IdP's emails on and off without touching the other settings", () => {
      // Setup
      const orgSettings = settings({ ssoMfaTrust: SsoMfaTrust.Signal });

      // Action
      orgSettings.changeSignInSettings({ trustSsoEmails: true }, []);
      const afterOn = orgSettings.toJSON();
      orgSettings.changeSignInSettings({ trustSsoEmails: false }, []);

      // Assert
      expect(afterOn).toMatchObject({ trustSsoEmails: true, ssoMfaTrust: SsoMfaTrust.Signal, authEnforced: false });
      expect(orgSettings.toJSON().trustSsoEmails).toBe(false);
    });
  });

  test("should trust the IdP's emails only where the instance allows it", () => {
    // Setup
    const trusting = settings({ trustSsoEmails: true });
    const notTrusting = settings();

    // Action
    const results = [
      trusting.trustsSsoEmails(true),
      trusting.trustsSsoEmails(false),
      notTrusting.trustsSsoEmails(true)
    ];

    // Assert
    expect(results).toEqual([true, false, false]);
  });

  describe("changeScim", () => {
    test("should enable SCIM with an active OIDC config and refuse it with only LDAP", () => {
      // Setup
      const withOidc = settings();
      const withLdap = settings();

      // Action
      withOidc.changeScim(true, [{ method: SsoProvider.Oidc }]);
      const enableWithLdap = () => withLdap.changeScim(true, [{ method: SsoProvider.Ldap }]);

      // Assert
      expect(withOidc.isScimEnabled).toBe(true);
      expect(enableWithLdap).toThrow("Cannot enable SCIM when neither SAML or OIDC is configured.");
    });

    test("should disable SCIM with no SSO config left", () => {
      // Setup
      const orgSettings = settings({ scimEnabled: true });

      // Action
      orgSettings.changeScim(false, []);

      // Assert
      expect(orgSettings.isScimEnabled).toBe(false);
    });
  });

  describe("disableEnforcement", () => {
    test("should turn enforcement and SCIM off and say whether either was on", () => {
      // Setup
      const enforced = settings({ authEnforced: true, bypassOrgAuthEnabled: true });
      const neither = settings();

      // Action
      const wasOn = enforced.disableEnforcement();
      const wasOff = neither.disableEnforcement();

      // Assert
      expect(wasOn).toBe(true);
      expect(wasOff).toBe(false);
      expect(enforced.toJSON()).toMatchObject({ authEnforced: false, scimEnabled: false, bypassOrgAuthEnabled: true });
    });
  });

  test("should record a Google sign-in", () => {
    // Setup
    const orgSettings = settings();

    // Action
    orgSettings.recordGoogleSsoUse(used);

    // Assert
    expect(orgSettings.toJSON().googleSsoAuthLastUsed).toEqual(used);
  });
});
