import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { OidcAuth, TOidcAuthRecord } from "../models/oidc-auth";
import { TOidcAuthStore, TOidcTemplateLinkStore, TOidcTemplatePatch } from "../services/dependencies";
import { TemplateLinkedAuthMethodStore } from "./template-linked-auth-method-store";

export class OidcAuthStore
  extends TemplateLinkedAuthMethodStore<OidcAuth, TOidcAuthRecord, TOidcTemplatePatch>
  implements TOidcAuthStore, TOidcTemplateLinkStore
{
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityOidcAuth,
      name: "IdentityOidcAuth",
      restore: (record) => OidcAuth.restore(record)
    });
  }
}
