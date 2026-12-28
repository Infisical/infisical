import { TableName, TDelegatedApprovalPolicies } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { DelegatedApprovalPolicy } from "../models/delegated-approval-policy";
import { DelegatedApprovalPolicyType } from "../models/delegated-enums";
import { TDelegatedApprovalPolicyStore } from "../services/dependencies";

const P = TableName.DelegatedApprovalPolicies;

const toModel = (row: TDelegatedApprovalPolicies) =>
  DelegatedApprovalPolicy.restore({
    id: row.id,
    policyId: row.policyId,
    type: row.type as DelegatedApprovalPolicyType,
    connectionId: row.connectionId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

export class DelegatedApprovalPolicyStore implements TDelegatedApprovalPolicyStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByPolicyId(policyId: string, options?: TReadOptions): Promise<DelegatedApprovalPolicy | null> {
    try {
      const row = (await this.connection.reader(options)(P).where({ policyId }).first()) as
        | TDelegatedApprovalPolicies
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find delegated approval policy" });
    }
  }

  async create(policy: DelegatedApprovalPolicy): Promise<DelegatedApprovalPolicy> {
    const record = policy.toJSON();
    try {
      const [row] = (await this.connection
        .writer()<TDelegatedApprovalPolicies>(P)
        .insert({ id: record.id, policyId: record.policyId, type: record.type, connectionId: record.connectionId })
        .returning("*")) as TDelegatedApprovalPolicies[];
      return toModel(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) {
        throw new RuleViolationError({
          message: `Approval policy with ID '${record.policyId}' already has a delegated approver configured`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "Create delegated approval policy" });
    }
  }

  async save(policy: DelegatedApprovalPolicy): Promise<DelegatedApprovalPolicy | null> {
    const record = policy.toJSON();
    try {
      const [row] = (await this.connection
        .writer()(P)
        .where({ policyId: record.policyId })
        .update({ type: record.type, connectionId: record.connectionId })
        .returning("*")) as TDelegatedApprovalPolicies[];
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Save delegated approval policy" });
    }
  }

  async deleteByPolicyId(policyId: string): Promise<DelegatedApprovalPolicy | null> {
    try {
      const [row] = (await this.connection
        .writer()(P)
        .where({ policyId })
        .delete()
        .returning("*")) as TDelegatedApprovalPolicies[];
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete delegated approval policy" });
    }
  }
}
