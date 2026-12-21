import { TAuthMethodConfig, TAuthMethodConfigRecord } from "../models/auth-method-config";
import { TTemplateLinkedConfigStore } from "../services/dependencies";
import { InMemoryAuthMethodStore } from "./in-memory-auth-method-store";
import { nextVersion } from "./row-version";

// Knex leaves a column out when its value is undefined.
const copyColumns = <T extends object>(columns: T): T =>
  Object.fromEntries(
    Object.entries(columns)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, Buffer.isBuffer(value) ? Buffer.from(value) : value])
  ) as T;

// A Kubernetes, OIDC or LDAP config store whose rows can be linked to an auth template.
export class InMemoryTemplateLinkedAuthMethodStore<
  TModel extends TAuthMethodConfig<TRecord>,
  TRecord extends TAuthMethodConfigRecord & { templateId?: string | null },
  TPatch extends Partial<TRecord>
>
  extends InMemoryAuthMethodStore<TModel, TRecord>
  implements TTemplateLinkedConfigStore<TPatch>
{
  async applyTemplateFields(link: { templateId: string; identityIds: string[] }, patch: TPatch): Promise<string[]> {
    return this.updateLinked(link, patch);
  }

  async unlinkTemplate(link: { templateId: string; identityIds?: string[] }): Promise<string[]> {
    return this.updateLinked(link, { templateId: null } as Partial<TRecord>);
  }

  // The identities whose config links the template, for the in-memory template usages.
  listLinkedIdentityIds(templateId: string): string[] {
    return [...this.rows.values()].filter((row) => row.templateId === templateId).map((row) => row.identityId);
  }

  private updateLinked(
    { templateId, identityIds }: { templateId: string; identityIds?: string[] },
    columns: Partial<TRecord>
  ): string[] {
    const written: string[] = [];
    this.rows.forEach((row, identityId) => {
      if (row.templateId !== templateId) return;
      if (identityIds && !identityIds.includes(identityId)) return;
      this.rows.set(identityId, {
        ...row,
        ...copyColumns(columns),
        version: nextVersion(row.version),
        updatedAt: new Date()
      });
      written.push(identityId);
    });
    return written;
  }
}
