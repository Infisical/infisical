import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TPamOrgUsageStore, TPamRootOrgUsage } from "../services/dependencies";

export class PamOrgUsageStore implements TPamOrgUsageStore {
  constructor(private readonly connection: TStoreConnection) {}

  // Counts roll up to the root org, so a sub-org's accounts land on its parent. Only root orgs with at least one
  // account are returned: every org gets a PAM project when it is created, so having one says nothing about use.
  async getUsageByRootOrg(options?: TReadOptions): Promise<TPamRootOrgUsage[]> {
    const reader = this.connection.reader(options);
    const orgColumns = [`${TableName.Organization}.rootOrgId`, `${TableName.Organization}.id`];
    const rootOrgIdSql = reader.raw(`COALESCE(??, ??)`, orgColumns);
    const rootOrgIdSelect = reader.raw(`COALESCE(??, ??) as "rootOrgId"`, orgColumns);

    try {
      // nextRotationAt is set only while the template schedules rotation and the account can rotate, so it is the
      // one signal for accounts that rotate automatically.
      const typeRows = (await reader(TableName.PamAccount)
        .join(TableName.Project, `${TableName.PamAccount}.projectId`, `${TableName.Project}.id`)
        .join(TableName.Organization, `${TableName.Project}.orgId`, `${TableName.Organization}.id`)
        .join(TableName.PamAccountTemplate, `${TableName.PamAccount}.templateId`, `${TableName.PamAccountTemplate}.id`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .groupBy(rootOrgIdSql)
        .groupBy(`${TableName.PamAccountTemplate}.type`)
        .select(rootOrgIdSelect, { accountType: `${TableName.PamAccountTemplate}.type` })
        .select(reader.raw(`count(*)::int as "accounts"`))
        .select(
          reader.raw(`(count(*) filter (where ?? is not null))::int as "rotatingAccounts"`, [
            `${TableName.PamAccount}.nextRotationAt`
          ])
        )) as {
        rootOrgId: string;
        accountType: string;
        accounts: number;
        rotatingAccounts: number;
      }[];

      // Joined through the session's project, not its account: deleting an account keeps its sessions with accountId
      // cleared, so their users and identities still count, while the account count covers only live accounts.
      const sessionRows = (await reader(TableName.PamSession)
        .join(TableName.Project, `${TableName.PamSession}.projectId`, `${TableName.Project}.id`)
        .join(TableName.Organization, `${TableName.Project}.orgId`, `${TableName.Organization}.id`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        // A launch that failed before connecting is saved without startedAt, so it doesn't count as use.
        .where(`${TableName.PamSession}.startedAt`, ">", reader.raw(`now() - interval '30 days'`))
        .groupBy(rootOrgIdSql)
        .select(rootOrgIdSelect)
        .select(reader.raw(`count(distinct ??)::int as "accounts"`, [`${TableName.PamSession}.accountId`]))
        .select(reader.raw(`count(distinct ??)::int as "users"`, [`${TableName.PamSession}.userId`]))
        .select(reader.raw(`count(distinct ??)::int as "identities"`, [`${TableName.PamSession}.identityId`]))) as {
        rootOrgId: string;
        accounts: number;
        users: number;
        identities: number;
      }[];

      const usageByRootOrgId = new Map<string, TPamRootOrgUsage>();
      typeRows.forEach(({ rootOrgId, accountType, accounts: count, rotatingAccounts }) => {
        let row = usageByRootOrgId.get(rootOrgId);
        if (!row) {
          row = {
            rootOrgId,
            accounts: 0,
            accountsByType: {},
            rotatingAccounts: 0,
            accountsWithSessionsLast30Days: 0,
            usersWithSessionsLast30Days: 0,
            identitiesWithSessionsLast30Days: 0
          };
          usageByRootOrgId.set(rootOrgId, row);
        }
        row.accounts += count;
        row.rotatingAccounts += rotatingAccounts;
        row.accountsByType[accountType] = count;
      });
      sessionRows.forEach(({ rootOrgId, accounts, users, identities }) => {
        const row = usageByRootOrgId.get(rootOrgId);
        if (!row) return;
        row.accountsWithSessionsLast30Days = accounts;
        row.usersWithSessionsLast30Days = users;
        row.identitiesWithSessionsLast30Days = identities;
      });

      return [...usageByRootOrgId.values()];
    } catch (error) {
      throw new DatabaseError({ error, name: "Get PAM usage by root org" });
    }
  }
}
