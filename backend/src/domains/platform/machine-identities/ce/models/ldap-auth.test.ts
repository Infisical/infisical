import { IdentityAuthMethod } from "@app/db/schemas";

import { LOCKOUT_DEFAULTS } from "../testing/auth-method-factories";
import { AccessTokenPolicy } from "./access-token-policy";
import { LdapAuth, TLdapAllowedField } from "./ldap-auth";

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const ldapAuth = (allowedFields: TLdapAllowedField[] | null = null) =>
  LdapAuth.create({
    identityId: "identity-1",
    policy: POLICY,
    lockout: LOCKOUT_DEFAULTS,
    url: "ldap://ldap.example.com",
    searchBase: "dc=example",
    searchFilter: "(uid={{username}})",
    encryptedBindDN: Buffer.from("dn"),
    encryptedBindPass: Buffer.from("pass"),
    encryptedLdapCaCertificate: null,
    allowedFields,
    templateId: "template-1"
  });

describe("LdapAuth", () => {
  test("should key the lockout on the trimmed, lower cased username", () => {
    // Action
    const selector = ldapAuth().lockoutSelector("  Alice.Smith ");

    // Assert
    expect(selector).toEqual({
      identityId: "identity-1",
      authMethod: IdentityAuthMethod.LDAP_AUTH,
      slug: "alice-smith"
    });
  });

  test("should restrict no user when it has no allowed fields", () => {
    // Assert
    expect(ldapAuth().findUserRefusal({ uid: "alice" })).toBeNull();
  });

  test("should name a missing or mismatched allowed field", () => {
    // Setup
    const config = ldapAuth([{ key: "department", value: "engineering, platform" }]);

    // Assert
    expect(config.findUserRefusal({ uid: "alice" })).toBe("Invalid request. Missing field department on user.");
    expect(config.findUserRefusal({ department: "sales" })).toBe(
      "Invalid request. User field 'department' does not match required fields."
    );
    expect(config.findUserRefusal({ department: "platform" })).toBeNull();
  });

  test("should allow a new URL only with a new bind password", () => {
    // Setup
    const config = ldapAuth();

    // Assert
    expect(() => config.assertMayMoveTo({ url: "ldap://ldap.example.com " })).not.toThrow();
    expect(() => config.assertMayMoveTo({ url: "ldap://other.example.com", bindPass: "new" })).not.toThrow();
    expect(() => config.assertMayMoveTo({ url: "ldap://other.example.com" })).toThrow(
      "Changing the LDAP URL requires supplying bindPass"
    );
    expect(() => config.assertMayMoveTo({ url: "ldap://other.example.com", templateName: "corp" })).toThrow(
      "LDAP auth template 'corp' has no bind password stored"
    );
  });

  test("should keep what an update leaves out and always write the template link", () => {
    // Setup
    const config = ldapAuth([{ key: "team", value: "infra" }]);

    // Action
    config.update({ searchBase: "dc=other", templateId: null, lockout: { lockoutThreshold: 7 } }, POLICY);

    // Assert
    expect(config.toJSON()).toMatchObject({
      url: "ldap://ldap.example.com",
      searchBase: "dc=other",
      encryptedBindPass: Buffer.from("pass"),
      allowedFields: [{ key: "team", value: "infra" }],
      templateId: null,
      lockoutEnabled: true,
      lockoutThreshold: 7
    });
  });
});
