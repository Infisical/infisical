import { TableName } from "@app/db/schemas";
import { TTransaction, unsealTransaction } from "@app/domains/lib/transactions";
import { DatabaseError } from "@app/lib/errors";

import { TAuthTemplateLockStore } from "../services/dependencies";

// Locks the template a method config is being linked to inside the config write's transaction, so a template edit or
// delete cannot slip in between reading the template and storing what was copied from it.
export class AuthTemplateLockStore implements TAuthTemplateLockStore {
  // eslint-disable-next-line class-methods-use-this
  async findUpdatedAtForShare(templateId: string, tx: TTransaction): Promise<Date | null> {
    try {
      const row = (await unsealTransaction(tx)(TableName.IdentityAuthTemplate)
        .where({ id: templateId })
        .forShare()
        .first("updatedAt")) as { updatedAt: Date } | undefined;
      return row?.updatedAt ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityAuthTemplateForShare" });
    }
  }
}
