import { RuleViolationError } from "@app/domains/lib/errors";

import { ldapSettings } from "../testing/ldap-config-store-contract";
import { LdapConfig } from "./ldap-config";

const MTLS_UNPAIRED = "clientCertificate and clientKeyCertificate must be provided together for mTLS.";

describe("LdapConfig", () => {
  test("should refuse a client certificate without its key, and the reverse", () => {
    // Action
    const certOnly = () =>
      LdapConfig.create({ orgId: "org-1", ...ldapSettings({ encryptedLdapClientCertificate: Buffer.from("cert") }) });
    const keyOnly = () =>
      LdapConfig.create({ orgId: "org-1", ...ldapSettings({ encryptedLdapClientKeyCertificate: Buffer.from("key") }) });

    // Assert
    expect(certOnly).toThrow(RuleViolationError);
    expect(certOnly).toThrow(MTLS_UNPAIRED);
    expect(keyOnly).toThrow(MTLS_UNPAIRED);
  });

  test("should refuse a change that removes only one half of the mTLS pair, leaving the config as it was", () => {
    // Setup
    const config = LdapConfig.create({
      orgId: "org-1",
      ...ldapSettings({
        encryptedLdapClientCertificate: Buffer.from("cert"),
        encryptedLdapClientKeyCertificate: Buffer.from("key")
      })
    });

    // Action
    const removeKey = () => config.reconfigure({ url: "ldaps://other:636", encryptedLdapClientKeyCertificate: null });

    // Assert
    expect(removeKey).toThrow(MTLS_UNPAIRED);
    expect(config.url).toBe("ldaps://ldap.example.com:636");
    expect(config.encryptedClientKeyCertificate).toEqual(Buffer.from("key"));
  });

  test("should keep fields the change leaves unset", () => {
    // Setup
    const config = LdapConfig.create({ orgId: "org-1", ...ldapSettings() });

    // Action
    config.reconfigure({ searchFilter: "(uid={{username}})" });

    // Assert
    expect(config.toJSON()).toMatchObject({
      searchFilter: "(uid={{username}})",
      groupSearchBase: "ou=groups,dc=example,dc=com",
      encryptedLdapBindPass: Buffer.from("bind-pass")
    });
  });

  test("should need a group search base to map groups", () => {
    // Setup
    const withBase = LdapConfig.create({ orgId: "org-1", ...ldapSettings() });
    const withoutBase = LdapConfig.create({ orgId: "org-1", ...ldapSettings({ groupSearchBase: "" }) });

    // Action
    const check = () => withoutBase.assertGroupSearchConfigured();

    // Assert
    expect(() => withBase.assertGroupSearchConfigured()).not.toThrow();
    expect(check).toThrow("Configure a group search base in your LDAP configuration in order to proceed.");
  });
});
