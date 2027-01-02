import { poolStoreConnection, ReadFrom } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { LdapConfig } from "../models/ldap-config";
import { OidcConfig } from "../models/oidc-config";
import { SamlConfig } from "../models/saml-config";
import { ScimToken } from "../models/scim-token";
import { ldapSettings } from "../testing/ldap-config-store-contract";
import { oidcSettings } from "../testing/oidc-config-store-contract";
import { samlSettings } from "../testing/saml-config-store-contract";
import { LdapConfigStore } from "./ldap-config-store";
import { OidcConfigStore } from "./oidc-config-store";
import { SamlConfigStore } from "./saml-config-store";
import { ScimTokenStore } from "./scim-token-store";
import { UserFederationInstanceCountStore } from "./user-federation-instance-count-store";

describe("UserFederationInstanceCountStore", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("should count every org's configs and tokens, inactive and expired ones included", async () => {
    // Setup
    const connection = poolStoreConnection(h.db);
    const [first, second] = [await h.factories.organization(), await h.factories.organization()];
    const saml = new SamlConfigStore(connection);
    await saml.insert(SamlConfig.create({ orgId: first.id, ...samlSettings() }, { hasCertificate: true }));
    await saml.insert(
      SamlConfig.create({ orgId: second.id, ...samlSettings({ isActive: false }) }, { hasCertificate: true })
    );
    await new OidcConfigStore(connection).insert(OidcConfig.create({ orgId: first.id, ...oidcSettings() }));
    await new LdapConfigStore(connection).insert(LdapConfig.create({ orgId: second.id, ...ldapSettings() }));
    const tokens = new ScimTokenStore(connection);
    const longAgo = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    await tokens.insert(ScimToken.create({ orgId: first.id, description: "expired", ttlDays: 30 }, longAgo));
    await tokens.insert(ScimToken.create({ orgId: first.id, description: "live", ttlDays: 0 }));
    await tokens.insert(ScimToken.create({ orgId: second.id, description: "other", ttlDays: 0 }));

    // Action
    const counts = await new UserFederationInstanceCountStore(connection).getInstanceCounts({
      readFrom: ReadFrom.Primary
    });

    // Assert
    expect(counts).toEqual({ samlConfigs: 2, oidcConfigs: 1, ldapConfigs: 1, scimTokens: 3 });
  });
});
