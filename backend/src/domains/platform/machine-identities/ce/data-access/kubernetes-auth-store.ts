import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { KubernetesAuth, TKubernetesAuthRecord } from "../models/kubernetes-auth";
import { TKubernetesAuthStore, TKubernetesTemplateLinkStore, TKubernetesTemplatePatch } from "../services/dependencies";
import { TemplateLinkedAuthMethodStore } from "./template-linked-auth-method-store";

export class KubernetesAuthStore
  extends TemplateLinkedAuthMethodStore<KubernetesAuth, TKubernetesAuthRecord, TKubernetesTemplatePatch>
  implements TKubernetesAuthStore, TKubernetesTemplateLinkStore
{
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityKubernetesAuth,
      name: "IdentityKubernetesAuth",
      restore: (record) => KubernetesAuth.restore(record)
    });
  }
}
