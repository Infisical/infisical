import { TTransactionRunner } from "@app/domains/lib/transactions";

import { ApprovalRequestGrantStatus } from "../../models/enums";
import { TApprovalGrantLock, TApprovalsStores } from "../dependencies";

export const lockActiveGrantWith =
  (transactionRunner: TTransactionRunner<TApprovalsStores>): TApprovalGrantLock =>
  (tx, grantId) =>
    transactionRunner.within(tx).run(async ({ stores }) => {
      const grant = await stores.approvalGrantStore.findByIdForUpdate(grantId);
      return grant?.status === ApprovalRequestGrantStatus.Active ? grant.toJSON() : null;
    });
