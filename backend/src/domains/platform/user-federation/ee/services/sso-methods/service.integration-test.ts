import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { SsoProvider } from "@app/lib/types";

import { LdapConfigStore } from "../../data-access/ldap-config-store";
import { OidcConfigStore } from "../../data-access/oidc-config-store";
import { SamlConfigStore } from "../../data-access/saml-config-store";
import { LdapConfig } from "../../models/ldap-config";
import { OidcConfig } from "../../models/oidc-config";
import { SamlConfig } from "../../models/saml-config";
import { ldapSettings } from "../../testing/ldap-config-store-contract";
import { oidcSettings } from "../../testing/oidc-config-store-contract";
import { samlSettings } from "../../testing/saml-config-store-contract";
import { SsoMethodService } from "./service";

describe("SsoMethodService on Postgres", () => {
  const h = setupIntegration();

  test("should give each org its active method, SAML before OIDC before LDAP, and leave out orgs with none", async () => {
    // Setup
    const connection = poolStoreConnection(h.db, () => h.db);
    const [samlConfigStore, oidcConfigStore, ldapConfigStore] = [
      new SamlConfigStore(connection),
      new OidcConfigStore(connection),
      new LdapConfigStore(connection)
    ];
    const service = new SsoMethodService(samlConfigStore, oidcConfigStore, ldapConfigStore);
    const [samlAndOidc, oidcAndLdap, ldapOnly, inactiveSaml, none] = await Promise.all(
      [1, 2, 3, 4, 5].map(async () => (await h.factories.organization()).id)
    );
    await samlConfigStore.insert(
      SamlConfig.create({ orgId: samlAndOidc, ...samlSettings() }, { hasCertificate: true })
    );
    await oidcConfigStore.insert(OidcConfig.create({ orgId: samlAndOidc, ...oidcSettings() }));
    await oidcConfigStore.insert(OidcConfig.create({ orgId: oidcAndLdap, ...oidcSettings() }));
    await ldapConfigStore.insert(LdapConfig.create({ orgId: oidcAndLdap, ...ldapSettings() }));
    await ldapConfigStore.insert(LdapConfig.create({ orgId: ldapOnly, ...ldapSettings() }));
    await samlConfigStore.insert(
      SamlConfig.create({ orgId: inactiveSaml, ...samlSettings({ isActive: false }) }, { hasCertificate: true })
    );

    // Action
    const methods = await service.findOrgAuthMethods([samlAndOidc, oidcAndLdap, ldapOnly, inactiveSaml, none]);

    // Assert
    expect(Object.fromEntries(methods)).toEqual({
      [samlAndOidc]: SsoProvider.Saml,
      [oidcAndLdap]: SsoProvider.Oidc,
      [ldapOnly]: SsoProvider.Ldap
    });
  });
});
