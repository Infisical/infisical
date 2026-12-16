import { DatabaseError } from "@app/lib/errors";

import { TAuthMethodConfig, TAuthMethodConfigRecord } from "../models/auth-method-config";
import { TTemplateLinkedConfigStore } from "../services/dependencies";
import { AuthMethodStore } from "./auth-method-store";

// The store of a method whose config can be copied from an auth template (Kubernetes, OIDC, LDAP).
export class TemplateLinkedAuthMethodStore<
  TModel extends TAuthMethodConfig<TRecord>,
  TRecord extends TAuthMethodConfigRecord & { templateId?: string | null },
  TPatch extends Partial<TRecord>
>
  extends AuthMethodStore<TModel, TRecord>
  implements TTemplateLinkedConfigStore<TPatch>
{
  async applyTemplateFields(link: { templateId: string; identityIds: string[] }, patch: TPatch): Promise<string[]> {
    try {
      return await this.updateLinked(link, patch);
    } catch (error) {
      throw new DatabaseError({ error, name: `Apply${this.config.name}TemplateFields` });
    }
  }

  async unlinkTemplate(link: { templateId: string; identityIds?: string[] }): Promise<string[]> {
    try {
      return await this.updateLinked(link, { templateId: null });
    } catch (error) {
      throw new DatabaseError({ error, name: `Unlink${this.config.name}Template` });
    }
  }

  private async updateLinked(
    { templateId, identityIds }: { templateId: string; identityIds?: string[] },
    columns: Record<string, unknown>
  ): Promise<string[]> {
    const query = this.connection.writer()(this.config.table).where({ templateId });
    if (identityIds) void query.whereIn("identityId", identityIds);
    const rows = (await query.update(columns).returning("identityId")) as { identityId: string }[];
    return rows.map(({ identityId }) => identityId);
  }
}
