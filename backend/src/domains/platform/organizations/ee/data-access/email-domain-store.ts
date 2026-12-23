import { TableName, TEmailDomains } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { orgTreeIds, selectAllTableCols } from "@app/lib/knex";

import { EmailDomain, EmailDomainStatus } from "../models/email-domain";
import { TEmailDomainPage, TEmailDomainPageQuery, TEmailDomainStore } from "../services/dependencies";

export class EmailDomainStore implements TEmailDomainStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listByOrg(orgId: string, options?: TReadOptions): Promise<EmailDomain[]> {
    try {
      const rows = await this.connection.reader(options)<TEmailDomains>(TableName.EmailDomains).where({ orgId });
      return rows.map((row) => EmailDomain.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListOrgEmailDomains" });
    }
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }, options?: TReadOptions): Promise<EmailDomain | null> {
    try {
      const row = await this.connection
        .reader(options)<TEmailDomains>(TableName.EmailDomains)
        .where({ id, orgId })
        .first();
      return row ? EmailDomain.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgEmailDomain" });
    }
  }

  async findById(id: string, options?: TReadOptions): Promise<EmailDomain | null> {
    try {
      const row = await this.connection.reader(options)<TEmailDomains>(TableName.EmailDomains).where({ id }).first();
      return row ? EmailDomain.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindEmailDomainById" });
    }
  }

  async listByDomain(domain: string, options?: TReadOptions): Promise<EmailDomain[]> {
    try {
      const rows = await this.connection.reader(options)<TEmailDomains>(TableName.EmailDomains).where({ domain });
      return rows.map((row) => EmailDomain.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListEmailDomainsByDomain" });
    }
  }

  async pageWithOrgNames(
    { offset, limit, searchTerm }: TEmailDomainPageQuery,
    options?: TReadOptions
  ): Promise<TEmailDomainPage> {
    try {
      const reader = this.connection.reader(options);
      const query = reader(TableName.EmailDomains).leftJoin(
        TableName.Organization,
        `${TableName.EmailDomains}.orgId`,
        `${TableName.Organization}.id`
      );
      if (searchTerm) {
        const pattern = `%${sanitizeSqlLikeString(searchTerm)}%`;
        void query.where((qb) => {
          void qb
            .where(`${TableName.EmailDomains}.domain`, "ilike", pattern)
            .orWhere(`${TableName.Organization}.name`, "ilike", pattern);
        });
      }
      const [rows, count] = await Promise.all([
        query
          .clone()
          .select(
            selectAllTableCols(TableName.EmailDomains),
            reader.ref("name").withSchema(TableName.Organization).as("orgName")
          )
          .orderBy(`${TableName.EmailDomains}.domain`, "asc")
          .limit(limit)
          .offset(offset) as Promise<(TEmailDomains & { orgName: string | null })[]>,
        query
          .clone()
          .count({ count: `${TableName.EmailDomains}.id` })
          .first() as Promise<{ count?: string | number } | undefined>
      ]);
      return {
        emailDomains: rows.map(({ orgName, ...row }) => ({ emailDomain: EmailDomain.restore(row), orgName })),
        total: toCount(count?.count)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "PageEmailDomainsWithOrgNames" });
    }
  }

  async countVerifiedInOrg(orgId: string, options?: TReadOptions): Promise<number> {
    try {
      const result = (await this.connection
        .reader(options)(TableName.EmailDomains)
        .where({ orgId, status: EmailDomainStatus.Verified })
        .count({ count: "*" })
        .first()) as { count?: string | number } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountVerifiedEmailDomains" });
    }
  }

  async countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const reader = this.connection.reader(options);
      const result = (await reader(TableName.EmailDomains)
        .whereIn("orgId", orgTreeIds(reader, rootOrgId))
        .count({ count: "*" })
        .first()) as { count?: string | number } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountEmailDomainsInOrgTree" });
    }
  }

  async isOrgAuthEnforced(orgId: string, options?: TReadOptions): Promise<boolean> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where({ id: orgId })
        .first("authEnforced")) as { authEnforced?: boolean | null } | undefined;
      return Boolean(row?.authEnforced);
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgAuthEnforced" });
    }
  }

  async listOrgManagementFlags(
    orgIds: string[],
    options?: TReadOptions
  ): Promise<{ id: string; scimEnabled: boolean; authEnforced: boolean }[]> {
    if (!orgIds.length) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Organization)
        .whereIn("id", orgIds)
        .select("id", "scimEnabled", "authEnforced")) as {
        id: string;
        scimEnabled?: boolean | null;
        authEnforced?: boolean | null;
      }[];
      return rows.map((row) => ({
        id: row.id,
        scimEnabled: Boolean(row.scimEnabled),
        authEnforced: Boolean(row.authEnforced)
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListOrgManagementFlags" });
    }
  }

  async isDomainVerifiedByAny(
    { domain, orgIds }: { domain: string; orgIds: string[] },
    options?: TReadOptions
  ): Promise<boolean> {
    if (!orgIds.length) return false;
    try {
      const row = await this.connection
        .reader(options)<TEmailDomains>(TableName.EmailDomains)
        .where({ domain, status: EmailDomainStatus.Verified })
        .whereIn("orgId", orgIds)
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "IsDomainVerifiedByAny" });
    }
  }

  async insert(domain: EmailDomain): Promise<EmailDomain> {
    try {
      const [row] = await this.connection
        .writer()<TEmailDomains>(TableName.EmailDomains)
        .insert(domain.toJSON())
        .returning("*");
      return EmailDomain.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "CreateEmailDomain" });
    }
  }

  async save(domain: EmailDomain): Promise<EmailDomain> {
    const { id, status, verifiedAt } = domain.toJSON();
    try {
      const [row] = await this.connection
        .writer()<TEmailDomains>(TableName.EmailDomains)
        .where({ id })
        .update({ status, verifiedAt })
        .returning("*");
      return EmailDomain.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateEmailDomain" });
    }
  }

  async deleteById(id: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.EmailDomains).where({ id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteEmailDomain" });
    }
  }
}
