import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { LdapAuth, TLdapAuthRecord } from "../models/ldap-auth";
import { TLdapAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class LdapAuthStore extends AuthMethodStore<LdapAuth, TLdapAuthRecord> implements TLdapAuthStore {
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityLdapAuth,
      name: "IdentityLdapAuth",
      restore: (record) => LdapAuth.restore(record),
      jsonColumns: ["allowedFields"]
    });
  }
}
