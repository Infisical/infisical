import { StateConflictError } from "@app/domains/lib/errors";
import { SsoProvider } from "@app/lib/types";

import { ldapSettings } from "../testing/ldap-config-store-contract";
import { oidcSettings } from "../testing/oidc-config-store-contract";
import { samlSettings } from "../testing/saml-config-store-contract";
import { LdapConfig } from "./ldap-config";
import { OidcConfig } from "./oidc-config";
import { SamlConfig } from "./saml-config";
import { SsoMethodSelection } from "./sso-method-selection";

const saml = (isActive: boolean) =>
  SamlConfig.create({ orgId: "org-1", ...samlSettings({ isActive }) }, { hasCertificate: true });
const oidc = (isActive: boolean) => OidcConfig.create({ orgId: "org-1", ...oidcSettings({ isActive }) });
const ldap = (isActive: boolean) => LdapConfig.create({ orgId: "org-1", ...ldapSettings({ isActive }) });

describe("SsoMethodSelection", () => {
  test("should list only active methods, with when each was last used", () => {
    // Setup
    const samlConfig = saml(true);
    samlConfig.recordUse(new Date("2026-01-01T00:00:00Z"));

    // Action
    const selection = SsoMethodSelection.fromConfigs({ saml: samlConfig, oidc: oidc(false), ldap: null });

    // Assert
    expect(selection.activeMethods).toEqual([{ method: SsoProvider.Saml, lastUsed: new Date("2026-01-01T00:00:00Z") }]);
    expect(selection.isActive(SsoProvider.Oidc)).toBe(false);
  });

  test("should let a method activate when no other is active, including when it is already active itself", () => {
    // Setup
    const selection = SsoMethodSelection.fromConfigs({ saml: saml(false), oidc: oidc(true), ldap: ldap(false) });

    // Action
    const activateOidc = () => selection.assertCanActivate(SsoProvider.Oidc);

    // Assert
    expect(activateOidc).not.toThrow();
  });

  test.each([
    [SsoProvider.Oidc, { saml: true, ldap: true }, "Cannot activate OIDC SSO because SAML SSO is active"],
    [SsoProvider.Saml, { saml: false, ldap: true }, "Cannot activate SAML SSO because LDAP SSO is active"],
    [SsoProvider.Ldap, { saml: true, ldap: false }, "Cannot activate LDAP SSO because SAML SSO is active"]
  ])("should refuse activating %s while another method is active", (method, active, message) => {
    // Setup
    const selection = SsoMethodSelection.fromConfigs({
      saml: saml(active.saml),
      oidc: null,
      ldap: ldap(active.ldap)
    });

    // Action
    const activate = () => selection.assertCanActivate(method);

    // Assert
    expect(activate).toThrow(StateConflictError);
    expect(activate).toThrow(message);
  });

  test("should tell the admin which method to deactivate", () => {
    // Setup
    const selection = SsoMethodSelection.fromConfigs({ saml: null, oidc: oidc(true), ldap: null });

    // Action
    const activate = () => selection.assertCanActivate(SsoProvider.Saml);

    // Assert
    expect(activate).toThrow(
      "Cannot activate SAML SSO because OIDC SSO is active for this organization. Deactivate OIDC SSO first."
    );
  });
});
