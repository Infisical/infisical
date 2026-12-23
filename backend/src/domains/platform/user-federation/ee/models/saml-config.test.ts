import { RuleViolationError } from "@app/domains/lib/errors";

import { samlSettings } from "../testing/saml-config-store-contract";
import { SamlConfig } from "./saml-config";
import { SamlProviders } from "./sso-config-fields";

const usedConfig = (overrides = {}) => {
  const config = SamlConfig.create({ orgId: "org-1", ...samlSettings(overrides) }, { hasCertificate: true });
  config.recordUse(new Date("2026-01-01T00:00:00Z"));
  return config;
};

describe("SamlConfig", () => {
  describe("create", () => {
    test("should allow an inactive draft without a certificate and refuse an active one", () => {
      // Action
      const draft = SamlConfig.create(
        { orgId: "org-1", ...samlSettings({ isActive: false }) },
        { hasCertificate: false }
      );
      const active = () =>
        SamlConfig.create({ orgId: "org-1", ...samlSettings({ isActive: true }) }, { hasCertificate: false });

      // Assert
      expect(draft.isActive).toBe(false);
      expect(active).toThrow(RuleViolationError);
      expect(active).toThrow("A certificate is required to activate SAML SSO.");
    });

    test("should allow group sync only for a provider that supports it", () => {
      // Action
      const google = SamlConfig.create(
        { orgId: "org-1", ...samlSettings({ authProvider: SamlProviders.GOOGLE_SAML, enableGroupSync: true }) },
        { hasCertificate: true }
      );
      const okta = () =>
        SamlConfig.create(
          { orgId: "org-1", ...samlSettings({ authProvider: SamlProviders.OKTA_SAML, enableGroupSync: true }) },
          { hasCertificate: true }
        );

      // Assert
      expect(google.syncsGroups).toBe(true);
      expect(okta).toThrow("Group sync is not supported for this SAML provider.");
    });
  });

  describe("reconfigure", () => {
    test("should keep the last use when only MFA settings change", () => {
      // Setup
      const config = usedConfig();

      // Action
      const result = config.reconfigure(
        { mfaSignalAttribute: "amr", mfaAttributeValues: ["mfa"] },
        { secretsChanged: false, hasCertificate: true }
      );

      // Assert
      expect(result).toEqual({ connectionChanged: false, enforcementMustBeDisabled: false });
      expect(config.hasBeenUsed).toBe(true);
      expect(config.isLastUsedReset).toBe(false);
    });

    test.each([
      ["a new certificate", {}, true],
      ["another provider", { authProvider: SamlProviders.AZURE_SAML }, false],
      ["turning group sync on", { authProvider: SamlProviders.GOOGLE_SAML, enableGroupSync: true }, false]
    ])("should reset the last use and lift enforcement for %s on an active config", (_case, patch, secretsChanged) => {
      // Setup
      const config = usedConfig();

      // Action
      const result = config.reconfigure(patch, { secretsChanged, hasCertificate: true });

      // Assert
      expect(result).toEqual({ connectionChanged: true, enforcementMustBeDisabled: true });
      expect(config.hasBeenUsed).toBe(false);
      expect(config.isLastUsedReset).toBe(true);
    });

    test("should not lift enforcement when the config being changed was inactive", () => {
      // Setup
      const config = usedConfig({ isActive: false });

      // Action
      const result = config.reconfigure({ isActive: true }, { secretsChanged: false, hasCertificate: true });

      // Assert
      expect(result).toEqual({ connectionChanged: true, enforcementMustBeDisabled: false });
      expect(config.isActive).toBe(true);
    });

    test("should refuse activating without a certificate and group sync for an unsupported provider", () => {
      // Setup
      const draft = SamlConfig.create(
        { orgId: "org-1", ...samlSettings({ isActive: false }) },
        { hasCertificate: false }
      );
      const config = usedConfig();

      // Action
      const activate = () => draft.reconfigure({ isActive: true }, { secretsChanged: false, hasCertificate: false });
      const groupSync = () =>
        config.reconfigure(
          { authProvider: SamlProviders.OKTA_SAML, enableGroupSync: true },
          { secretsChanged: false, hasCertificate: true }
        );

      // Assert
      expect(activate).toThrow("A certificate is required to activate SAML SSO.");
      expect(groupSync).toThrow("Group sync is not supported for this SAML provider.");
      expect(draft.isActive).toBe(false);
      expect(config.syncsGroups).toBe(false);
    });

    test("should check group sync against the current provider and turn it off when the provider changes", () => {
      // Setup
      const okta = usedConfig({ authProvider: SamlProviders.OKTA_SAML });
      const google = usedConfig({ authProvider: SamlProviders.GOOGLE_SAML, enableGroupSync: true });

      // Action
      const turnOn = () => okta.reconfigure({ enableGroupSync: true }, { secretsChanged: false, hasCertificate: true });
      google.reconfigure({ authProvider: SamlProviders.OKTA_SAML }, { secretsChanged: false, hasCertificate: true });

      // Assert
      expect(turnOn).toThrow("Group sync is not supported for this SAML provider.");
      expect(google.syncsGroups).toBe(false);
    });
  });
});
