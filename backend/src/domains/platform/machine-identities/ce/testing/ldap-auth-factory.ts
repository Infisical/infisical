import { LdapAuth } from "../models/ldap-auth";
import { LOCKOUT_DEFAULTS } from "./auth-method-factories";
import { TAuthMethodModelFactory } from "./auth-method-store-contract";

export const ldapAuthFactory: TAuthMethodModelFactory<LdapAuth> = {
  create: (identityId, policy) =>
    LdapAuth.create({
      identityId,
      policy,
      lockout: LOCKOUT_DEFAULTS,
      url: "ldaps://ldap.example.com:636",
      searchBase: "ou=people,dc=example,dc=com",
      searchFilter: "(uid={{username}})",
      encryptedBindDN: Buffer.from("encrypted-bind-dn"),
      encryptedBindPass: Buffer.from("encrypted-bind-pass"),
      encryptedLdapCaCertificate: Buffer.from("encrypted-ca"),
      allowedFields: [{ key: "department", value: "engineering,platform" }],
      templateId: null
    }),
  change: (ldapAuth, policy) => {
    ldapAuth.update(
      {
        url: "ldaps://ldap2.example.com:636",
        searchFilter: "(mail={{username}})",
        encryptedBindPass: Buffer.from("rotated-bind-pass"),
        allowedFields: [{ key: "team", value: "infra" }],
        templateId: null,
        lockout: { lockoutEnabled: false, lockoutThreshold: 5 }
      },
      policy
    );
  }
};
