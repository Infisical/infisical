import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { KubernetesAuth, TKubernetesAuthRecord } from "../models/kubernetes-auth";
import { TKubernetesAuthStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

export class KubernetesAuthStore
  extends AuthMethodStore<KubernetesAuth, TKubernetesAuthRecord>
  implements TKubernetesAuthStore
{
  constructor(connection: TStoreConnection) {
    super(connection, {
      table: TableName.IdentityKubernetesAuth,
      name: "IdentityKubernetesAuth",
      restore: (record) => KubernetesAuth.restore(record)
    });
  }
}
