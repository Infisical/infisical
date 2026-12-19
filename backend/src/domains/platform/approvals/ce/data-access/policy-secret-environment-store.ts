import { TableName, TApprovalPolicySecretEnvironments } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ApprovalPolicyType } from "../models/enums";
import { PolicySecretEnvironment } from "../models/policy-secret-environment";
import { TPolicySecretEnvironmentStore } from "../services/dependencies";

const E = TableName.ApprovalPolicySecretEnvironment;
const P = TableName.ApprovalPolicies;

const toModel = (row: TApprovalPolicySecretEnvironments) =>
  PolicySecretEnvironment.restore({ policyId: row.policyId, envId: row.envId, secretPath: row.secretPath });

export class PolicySecretEnvironmentStore implements TPolicySecretEnvironmentStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listInEnvironment(
    filter: { envId: string; policyIds: string[] },
    options?: TReadOptions
  ): Promise<PolicySecretEnvironment[]> {
    if (!filter.policyIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(E)
        .where({ envId: filter.envId })
        .where(inList(knex, `${E}.policyId`, filter.policyIds, "uuid"))) as TApprovalPolicySecretEnvironments[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List approval policy secret environments" });
    }
  }

  async lockByPolicyId(policyId: string): Promise<void> {
    try {
      await this.connection.writer()(E).forUpdate().where({ policyId }).orderBy("id", "asc");
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy secret environments by policy id for update" });
    }
  }

  async create(environments: PolicySecretEnvironment[]): Promise<void> {
    if (!environments.length) return;
    try {
      await this.connection
        .writer()(E)
        .insert(environments.map((environment) => environment.toJSON()));
    } catch (error) {
      throw new DatabaseError({ error, name: "Create approval policy secret environments" });
    }
  }

  async deleteByPolicyId(policyId: string): Promise<void> {
    try {
      await this.connection.writer()(E).where({ policyId }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete approval policy secret environments" });
    }
  }

  async findSecretAccessPolicyForPath(
    filter: { envIds: string[]; secretPath: string; excludePolicyId?: string },
    options?: TReadOptions
  ): Promise<{ policyId: string; policyName: string; envId: string } | null> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(E)
        .join(P, `${P}.id`, `${E}.policyId`)
        .where(`${P}.type`, ApprovalPolicyType.SecretAccess)
        .whereIn(`${E}.envId`, filter.envIds)
        .where(`${E}.secretPath`, filter.secretPath);
      if (filter.excludePolicyId) void query.whereNot(`${P}.id`, filter.excludePolicyId);
      const row = (await query
        .select(
          knex.ref("id").withSchema(P).as("policyId"),
          knex.ref("name").withSchema(P).as("policyName"),
          knex.ref("envId").withSchema(E)
        )
        .first()) as { policyId: string; policyName: string; envId: string } | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy by env ids and secret path" });
    }
  }

  async findPolicyInEnvironment(
    envId: string,
    options?: TReadOptions
  ): Promise<{ policyName: string; policyType: ApprovalPolicyType } | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(E)
        .join(P, `${P}.id`, `${E}.policyId`)
        .where(`${E}.envId`, envId)
        .select(knex.ref("name").withSchema(P).as("policyName"), knex.ref("type").withSchema(P).as("policyType"))
        .first()) as { policyName: string; policyType: ApprovalPolicyType } | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy by env id" });
    }
  }

  async countPoliciesByEnvIds(envIds: string[], options?: TReadOptions): Promise<Record<string, number>> {
    try {
      const rows = (await this.connection
        .reader(options)(E)
        .whereIn("envId", envIds)
        .groupBy("envId")
        .select("envId")
        .countDistinct({ count: "policyId" })) as { envId: string; count: string | number }[];
      return Object.fromEntries(rows.map((row) => [row.envId, toCount(row.count)]));
    } catch (error) {
      throw new DatabaseError({ error, name: "Count approval policies by environment" });
    }
  }
}
