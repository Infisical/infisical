import { TStoreLocks } from "@app/domains/lib/transactions";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TApprovalsStores } from "../services/dependencies";
import { InMemoryApprovalGrantStore } from "./in-memory-approval-grant-store";
import { InMemoryApprovalPolicyStore } from "./in-memory-approval-policy-store";
import { InMemoryApprovalRequestStore } from "./in-memory-approval-request-store";
import { InMemoryApprovalSlackMessageStore } from "./in-memory-approval-slack-message-store";
import { InMemoryApprovalsLocks } from "./in-memory-approvals-locks";
import { InMemoryApprovalsState } from "./in-memory-approvals-state";
import { InMemoryAutoApprovalConfigStore } from "./in-memory-auto-approval-config-store";
import { InMemoryDelegatedApprovalPolicyStore } from "./in-memory-delegated-approval-policy-store";
import { InMemoryDelegatedApprovalRequestStore } from "./in-memory-delegated-approval-request-store";
import { InMemoryPolicySecretEnvironmentStore } from "./in-memory-policy-secret-environment-store";

// Approvals' stores in memory: one state behind the transaction runner and the pool stores used outside a transaction.
// Each transaction gets its own store instances, so a hook set on a pool store fires only for reads outside one.
export class InMemoryApprovalsStores {
  readonly state: InMemoryApprovalsState;

  readonly stores: {
    approvalPolicyStore: InMemoryApprovalPolicyStore;
    approvalRequestStore: InMemoryApprovalRequestStore;
    approvalGrantStore: InMemoryApprovalGrantStore;
    autoApprovalConfigStore: InMemoryAutoApprovalConfigStore;
    delegatedApprovalPolicyStore: InMemoryDelegatedApprovalPolicyStore;
    delegatedApprovalRequestStore: InMemoryDelegatedApprovalRequestStore;
    approvalSlackMessageStore: InMemoryApprovalSlackMessageStore;
    policySecretEnvironmentStore: InMemoryPolicySecretEnvironmentStore;
  };

  readonly transactionRunner: InMemoryTransactionRunner<TApprovalsStores>;

  constructor(now?: () => Date) {
    this.state = new InMemoryApprovalsState(now);
    this.stores = {
      approvalPolicyStore: new InMemoryApprovalPolicyStore(this.state),
      approvalRequestStore: new InMemoryApprovalRequestStore(this.state),
      approvalGrantStore: new InMemoryApprovalGrantStore(this.state),
      autoApprovalConfigStore: new InMemoryAutoApprovalConfigStore(this.state),
      delegatedApprovalPolicyStore: new InMemoryDelegatedApprovalPolicyStore(this.state),
      delegatedApprovalRequestStore: new InMemoryDelegatedApprovalRequestStore(this.state),
      approvalSlackMessageStore: new InMemoryApprovalSlackMessageStore(this.state),
      policySecretEnvironmentStore: new InMemoryPolicySecretEnvironmentStore(this.state)
    };
    this.transactionRunner = new InMemoryTransactionRunner<TApprovalsStores>(this.state, (locks: TStoreLocks) => ({
      approvalPolicyStore: new InMemoryApprovalPolicyStore(this.state),
      approvalRequestStore: new InMemoryApprovalRequestStore(this.state),
      approvalGrantStore: new InMemoryApprovalGrantStore(this.state),
      autoApprovalConfigStore: new InMemoryAutoApprovalConfigStore(this.state),
      delegatedApprovalPolicyStore: new InMemoryDelegatedApprovalPolicyStore(this.state),
      delegatedApprovalRequestStore: new InMemoryDelegatedApprovalRequestStore(this.state),
      approvalSlackMessageStore: new InMemoryApprovalSlackMessageStore(this.state),
      policySecretEnvironmentStore: new InMemoryPolicySecretEnvironmentStore(this.state),
      locks: new InMemoryApprovalsLocks(locks)
    }));
  }
}
