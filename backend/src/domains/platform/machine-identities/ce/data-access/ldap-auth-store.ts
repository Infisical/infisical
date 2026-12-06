import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { LdapAuth, TLdapAuthRecord } from "../models/ldap-auth";
import { TLdapAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

// allowed_fields is nullable jsonb and null means no restriction, but the base store writes a missing JSON list as [],
// so a null list is left out of the write: an insert keeps the column's null, and an update never clears a list.
const withoutNullAllowedFields = (ldapAuth: LdapAuth): LdapAuth => {
  const { allowedFields, ...record } = ldapAuth.toJSON();
  if (allowedFields !== null) return ldapAuth;
  return { toJSON: () => record } as unknown as LdapAuth;
};

export class LdapAuthStore extends AuthMethodStore<LdapAuth, TLdapAuthRecord> implements TLdapAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityLdapAuth,
      name: "IdentityLdapAuth",
      restore: (record) => LdapAuth.restore(record),
      jsonColumns: ["allowedFields"]
    });
  }

  override async insert(ldapAuth: LdapAuth): Promise<LdapAuth> {
    return super.insert(withoutNullAllowedFields(ldapAuth));
  }

  override async update(ldapAuth: LdapAuth): Promise<LdapAuth> {
    return super.update(withoutNullAllowedFields(ldapAuth));
  }
}
