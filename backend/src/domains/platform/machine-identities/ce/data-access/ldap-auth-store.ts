import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { LdapAuth, TLdapAuthRecord } from "../models/ldap-auth";
import { TLdapAuthStore, TLdapTemplateLinkStore, TLdapTemplatePatch } from "../services/dependencies";
import { TemplateLinkedAuthMethodStore } from "./template-linked-auth-method-store";

export class LdapAuthStore
  extends TemplateLinkedAuthMethodStore<LdapAuth, TLdapAuthRecord, TLdapTemplatePatch>
  implements TLdapAuthStore, TLdapTemplateLinkStore
{
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityLdapAuth,
      name: "IdentityLdapAuth",
      restore: (record) => LdapAuth.restore(record),
      jsonColumns: ["allowedFields"]
    });
  }
}
