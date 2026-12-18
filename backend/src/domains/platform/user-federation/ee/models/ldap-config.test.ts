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
    const removeKey = () =>
      config.reconfigure(
        { url: "ldaps://other:636", encryptedLdapClientKeyCertificate: null },
        { credentialsChanged: true }
      );

    // Assert
    expect(removeKey).toThrow(MTLS_UNPAIRED);
    expect(config.url).toBe("ldaps://ldap.example.com:636");
    expect(config.encryptedClientKeyCertificate).toEqual(Buffer.from("key"));
  });

  test("should keep fields the change leaves unset", () => {
    // Setup
    const config = LdapConfig.create({ orgId: "org-1", ...ldapSettings() });

    // Action
    config.reconfigure({ searchFilter: "(uid={{username}})" }, { credentialsChanged: false });

    // Assert
    expect(config.toJSON()).toMatchObject({
      searchFilter: "(uid={{username}})",
      groupSearchBase: "ou=groups,dc=example,dc=com",
      encryptedLdapBindPass: Buffer.from("bind-pass")
    });
  });

  test("should treat a connection change as needing a new sign-in, and turning enforcement off when active", () => {
    // Setup
    const active = LdapConfig.create({ orgId: "org-1", ...ldapSettings() });
    active.recordUse(new Date("2026-01-01T00:00:00Z"));
    const inactive = LdapConfig.create({ orgId: "org-1", ...ldapSettings({ isActive: false }) });

    // Action
    const activeChange = active.reconfigure({ url: "ldaps://other:636" }, { credentialsChanged: false });
    const inactiveChange = inactive.reconfigure({}, { credentialsChanged: true });

    // Assert
    expect(activeChange).toEqual({ connectionChanged: true, enforcementMustBeDisabled: true });
    expect(active.lastUsed).toBeNull();
    expect(active.isLastUsedReset).toBe(true);
    expect(inactiveChange).toEqual({ connectionChanged: true, enforcementMustBeDisabled: false });
  });

  test("should not count group search fields or resent values as a connection change", () => {
    // Setup
    const config = LdapConfig.create({ orgId: "org-1", ...ldapSettings() });
    config.recordUse(new Date("2026-01-01T00:00:00Z"));

    // Action
    const change = config.reconfigure(
      {
        url: config.url,
        groupSearchBase: "ou=teams,dc=example,dc=com",
        groupSearchFilter: "(member={{.UserDN}})"
      },
      { credentialsChanged: false }
    );

    // Assert
    expect(change).toEqual({ connectionChanged: false, enforcementMustBeDisabled: false });
    expect(config.lastUsed).toEqual(new Date("2026-01-01T00:00:00Z"));
    expect(config.isLastUsedReset).toBe(false);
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
