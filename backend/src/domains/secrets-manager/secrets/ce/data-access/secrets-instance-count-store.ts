import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TSecretsInstanceCounts, TSecretsInstanceCountStore } from "../services/dependencies";

export class SecretsInstanceCountStore implements TSecretsInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TSecretsInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const [
        legacySecrets,
        v2Secrets,
        environments,
        secretSyncs,
        secretSyncRows,
        integrations,
        integrationRows,
        dynamicSecrets,
        secretRotations,
        webhooks,
        honeyTokens,
        proxiedServices,
        proxiedServicesUsedLast7Days
      ] = await Promise.all([
        knex(TableName.Secret).count().first(),
        knex(TableName.SecretV2).count().first(),
        knex(TableName.Environment).whereNull("deleteAfter").count().first(),
        knex(TableName.SecretSync).count().first(),
        knex(TableName.SecretSync).select("destination").count("* as count").groupBy("destination"),
        knex(TableName.Integration).count().first(),
        knex(TableName.Integration).select("integration").count("* as count").groupBy("integration"),
        knex(TableName.DynamicSecret).count().first(),
        knex(TableName.SecretRotationV2).count().first(),
        knex(TableName.Webhook).count().first(),
        knex(TableName.HoneyToken).count().first(),
        knex(TableName.ProxiedService).count().first(),
        knex(TableName.ProxiedService)
          .whereNotNull("lastUsedAt")
          .whereRaw(`"lastUsedAt" > NOW() - INTERVAL '7 days'`)
          .count()
          .first()
      ]);

      const secretSyncBreakdown: Record<string, number> = {};
      for (const row of secretSyncRows as unknown as { destination: string; count: string }[]) {
        secretSyncBreakdown[row.destination] = toCount(row.count);
      }

      const integrationBreakdown: Record<string, number> = {};
      for (const row of integrationRows as unknown as { integration: string; count: string }[]) {
        integrationBreakdown[row.integration] = toCount(row.count);
      }

      return {
        secrets: toCount(legacySecrets?.count) + toCount(v2Secrets?.count),
        environments: toCount(environments?.count),
        secretSyncs: toCount(secretSyncs?.count),
        secretSyncBreakdown,
        integrations: toCount(integrations?.count),
        integrationBreakdown,
        dynamicSecrets: toCount(dynamicSecrets?.count),
        secretRotations: toCount(secretRotations?.count),
        webhooks: toCount(webhooks?.count),
        honeyTokens: toCount(honeyTokens?.count),
        proxiedServices: toCount(proxiedServices?.count),
        proxiedServicesUsedLast7Days: toCount(proxiedServicesUsedLast7Days?.count)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetSecretsInstanceCounts" });
    }
  }
}
