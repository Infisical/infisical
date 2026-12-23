import { TableName } from "@app/db/schemas";
import { TIdentityAuthTemplates } from "@app/db/schemas/identity-auth-templates";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";
import { orgTreeIds } from "@app/lib/knex";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { AuthTemplate } from "../models/auth-template";
import { TAuthTemplateChange, TAuthTemplateStore, TAuthTemplateUsage } from "../services/dependencies";

const CONFIG_TABLE_BY_METHOD: Record<string, TableName> = {
  ldap: TableName.IdentityLdapAuth,
  kubernetes: TableName.IdentityKubernetesAuth,
  oidc: TableName.IdentityOidcAuth
};

const restore = (row: TIdentityAuthTemplates) => AuthTemplate.restore(row);

export class AuthTemplateStore implements TAuthTemplateStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(template: AuthTemplate): Promise<AuthTemplate> {
    try {
      const { createdAt, updatedAt, ...columns } = template.toJSON();
      const [row] = (await this.connection
        .writer()(TableName.IdentityAuthTemplate)
        .insert(columns)
        .returning("*")) as TIdentityAuthTemplates[];
      return restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertIdentityAuthTemplate" });
    }
  }

  async update(
    id: string,
    { name, encryptedFields, gatewayColumns }: TAuthTemplateChange
  ): Promise<AuthTemplate | null> {
    try {
      const columns = {
        ...(name !== undefined && { name }),
        ...(encryptedFields && { templateFields: encryptedFields }),
        ...gatewayColumns
      };
      const db = this.connection.writer();
      const [row] = (
        Object.keys(columns).length > 0
          ? await db(TableName.IdentityAuthTemplate).where({ id }).update(columns).returning("*")
          : await db(TableName.IdentityAuthTemplate).where({ id })
      ) as TIdentityAuthTemplates[];
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateIdentityAuthTemplate" });
    }
  }

  async deleteById(id: string): Promise<AuthTemplate | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.IdentityAuthTemplate)
        .where({ id })
        .delete()
        .returning("*")) as TIdentityAuthTemplates[];
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteIdentityAuthTemplate" });
    }
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }, options?: TReadOptions): Promise<AuthTemplate | null> {
    if (!isUuidV4(id)) return null;
    try {
      const row = (await this.connection
        .reader(options)(TableName.IdentityAuthTemplate)
        .where({ id, orgId })
        .first()) as TIdentityAuthTemplates | undefined;
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityAuthTemplateInOrg" });
    }
  }

  async findByIdForUpdate(id: string): Promise<AuthTemplate | null> {
    try {
      const row = (await this.connection.writer()(TableName.IdentityAuthTemplate).where({ id }).forUpdate().first()) as
        | TIdentityAuthTemplates
        | undefined;
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityAuthTemplateForUpdate" });
    }
  }

  async listByOrg(
    orgId: string,
    { limit, offset, search }: { limit?: number; offset?: number; search?: string },
    options?: TReadOptions
  ): Promise<{ templates: AuthTemplate[]; totalCount: number }> {
    try {
      const db = this.connection.reader(options);
      const filtered = () => {
        const query = db(TableName.IdentityAuthTemplate).where({ orgId });
        if (search) void query.whereRaw("LOWER(name) LIKE ?", [`%${search.toLowerCase()}%`]);
        return query;
      };
      const page = filtered().orderBy("createdAt", "desc");
      if (limit !== undefined) void page.limit(limit);
      if (offset !== undefined) void page.offset(offset);
      const [rows, [{ count }]] = await Promise.all([
        page as Promise<TIdentityAuthTemplates[]>,
        filtered().count("* as count") as unknown as Promise<[{ count: string | number }]>
      ]);
      return { templates: rows.map(restore), totalCount: toCount(count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListIdentityAuthTemplatesByOrg" });
    }
  }

  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const db = this.connection.reader(options);
      const row = (await db(TableName.IdentityAuthTemplate)
        .whereIn("orgId", orgTreeIds(db, rootOrgId))
        .count("* as count")
        .first()) as { count?: string | number } | undefined;
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountIdentityAuthTemplatesInOrgTree" });
    }
  }

  async listByAuthMethod(
    { orgId, authMethod }: { orgId: string; authMethod: string },
    options?: TReadOptions
  ): Promise<AuthTemplate[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.IdentityAuthTemplate)
        .where({ orgId, authMethod })
        .orderBy("createdAt", "desc")) as TIdentityAuthTemplates[];
      return rows.map(restore);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListIdentityAuthTemplatesByAuthMethod" });
    }
  }

  async findUsages(
    { templateId, authMethod }: { templateId: string; authMethod: string },
    options?: TReadOptions
  ): Promise<TAuthTemplateUsage[]> {
    const table = Object.hasOwn(CONFIG_TABLE_BY_METHOD, authMethod) ? CONFIG_TABLE_BY_METHOD[authMethod] : undefined;
    if (!table) {
      throw new RuleViolationError({ message: `Templates with auth method '${authMethod}' are not supported` });
    }
    try {
      const db = this.connection.reader(options);
      return (await db(table)
        .join(TableName.Identity, `${table}.identityId`, `${TableName.Identity}.id`)
        .where(`${table}.templateId`, templateId)
        .select(
          db.ref("identityId").withSchema(table),
          db.ref("name").withSchema(TableName.Identity).as("identityName"),
          db.ref("projectId").withSchema(TableName.Identity).as("identityProjectId")
        )) as TAuthTemplateUsage[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindIdentityAuthTemplateUsages" });
    }
  }
}
