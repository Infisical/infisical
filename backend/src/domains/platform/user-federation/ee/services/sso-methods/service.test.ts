import { SsoProvider } from "@app/lib/types";

import { LdapConfig } from "../../models/ldap-config";
import { OidcConfig } from "../../models/oidc-config";
import { SamlConfig } from "../../models/saml-config";
import { SamlProviders } from "../../models/sso-config-fields";
import { InMemoryLdapConfigStore } from "../../testing/in-memory-ldap-config-store";
import { InMemoryOidcConfigStore } from "../../testing/in-memory-oidc-config-store";
import { InMemorySamlConfigStore } from "../../testing/in-memory-saml-config-store";
import { SsoMethodService } from "./service";

const ORG_ID = "org-id";
const blob = Buffer.from("encrypted");

const setup = () => {
  const samlConfigStore = new InMemorySamlConfigStore();
  const oidcConfigStore = new InMemoryOidcConfigStore();
  const ldapConfigStore = new InMemoryLdapConfigStore();
  return {
    samlConfigStore,
    oidcConfigStore,
    ldapConfigStore,
    service: new SsoMethodService(samlConfigStore, oidcConfigStore, ldapConfigStore)
  };
};

const saml = (orgId: string, isActive: boolean) =>
  SamlConfig.create(
    {
      orgId,
      authProvider: SamlProviders.OKTA_SAML,
      isActive,
      encryptedSamlEntryPoint: blob,
      encryptedSamlIssuer: blob,
      encryptedSamlCertificate: blob
    },
    { hasCertificate: true }
  );

const oidc = (orgId: string, isActive: boolean) =>
  OidcConfig.create({
    orgId,
    configurationType: "discoveryURL",
    isActive,
    encryptedOidcClientId: blob,
    encryptedOidcClientSecret: blob
  });

const ldap = (orgId: string, isActive: boolean) =>
  LdapConfig.create({
    orgId,
    isActive,
    url: "ldaps://ldap.example.com",
    searchBase: "dc=example,dc=com",
    encryptedLdapBindDN: blob,
    encryptedLdapBindPass: blob
  });

describe("SsoMethodService", () => {
  test("lists only the org's active methods, with when each was last used", async () => {
    // Setup
    const { service, samlConfigStore, oidcConfigStore, ldapConfigStore } = setup();
    const usedAt = new Date("2026-01-01T00:00:00Z");
    const samlConfig = saml(ORG_ID, true);
    samlConfig.recordUse(usedAt);
    await samlConfigStore.insert(samlConfig);
    await oidcConfigStore.insert(oidc(ORG_ID, false));
    await ldapConfigStore.insert(ldap("other-org", true));

    // Action
    const methods = await service.listActiveMethods(ORG_ID);

    // Assert
    expect(methods).toEqual([{ method: SsoProvider.Saml, lastUsed: usedAt }]);
  });

  test("refuses activating a method while another is active", async () => {
    // Setup
    const { service, ldapConfigStore } = setup();
    await ldapConfigStore.insert(ldap(ORG_ID, true));

    // Action
    const selection = await service.getSelection(ORG_ID);

    // Assert
    expect(() => selection.assertCanActivate(SsoProvider.Oidc)).toThrow(
      "Cannot activate OIDC SSO because LDAP SSO is active for this organization. Deactivate LDAP SSO first."
    );
    expect(() => selection.assertCanActivate(SsoProvider.Ldap)).not.toThrow();
  });

  test("gives each org its active method, SAML before OIDC before LDAP, and leaves out orgs with none", async () => {
    // Setup
    const { service, samlConfigStore, oidcConfigStore, ldapConfigStore } = setup();
    await samlConfigStore.insert(saml("saml-and-oidc", true));
    await oidcConfigStore.insert(oidc("saml-and-oidc", true));
    await oidcConfigStore.insert(oidc("oidc-and-ldap", true));
    await ldapConfigStore.insert(ldap("oidc-and-ldap", true));
    await ldapConfigStore.insert(ldap("ldap-only", true));
    await samlConfigStore.insert(saml("inactive-saml", false));
    await ldapConfigStore.insert(ldap("not-asked", true));

    // Action
    const methods = await service.findOrgAuthMethods(["saml-and-oidc", "oidc-and-ldap", "ldap-only", "inactive-saml"]);

    // Assert
    expect(Object.fromEntries(methods)).toEqual({
      "saml-and-oidc": SsoProvider.Saml,
      "oidc-and-ldap": SsoProvider.Oidc,
      "ldap-only": SsoProvider.Ldap
    });
    expect(await service.findOrgAuthMethods([])).toEqual(new Map());
  });
});
