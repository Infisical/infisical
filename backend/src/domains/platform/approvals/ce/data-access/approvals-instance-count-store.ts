import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ApprovalPolicyType } from "../models/enums";
import { TApprovalsInstanceCounts, TApprovalsInstanceCountStore } from "../services/dependencies";

export class ApprovalsInstanceCountStore implements TApprovalsInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TApprovalsInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const countPolicies = async (type: ApprovalPolicyType) => {
        const row = await knex(TableName.ApprovalPolicies).where({ type }).count().first();
        return toCount(row?.count);
      };
      const [secretApprovalPolicies, accessApprovalPolicies] = await Promise.all([
        countPolicies(ApprovalPolicyType.SecretChange),
        countPolicies(ApprovalPolicyType.SecretAccess)
      ]);
      return { secretApprovalPolicies, accessApprovalPolicies };
    } catch (error) {
      throw new DatabaseError({ error, name: "GetApprovalsInstanceCounts" });
    }
  }
}
