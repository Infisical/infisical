import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner, TTransactionRunner } from "@app/domains/lib/transactions";
import type {
  TGroupMemberService,
  TGroupService,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import type { TEventConsumer, TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";

import { ApprovalGrantStore } from "./data-access/approval-grant-store";
import { ApprovalPolicyStore } from "./data-access/approval-policy-store";
import { ApprovalRequestStore } from "./data-access/approval-request-store";
import { PostgresApprovalsLocks } from "./data-access/approvals-locks";
import { AutoApprovalConfigStore } from "./data-access/auto-approval-config-store";
import { ApprovalAccessService, TApprovalAccessService } from "./services/access/service";
import { PrivilegeGrantsDeletedConsumer } from "./services/consumers/privilege-grants-deleted-consumer";
import { ApprovalDecisionService, TApprovalDecisionService } from "./services/decisions/service";
import {
  TApprovalReads,
  TApprovalsLegacyPorts,
  TApprovalsStores,
  TApprovalScope,
  TApprovalType
} from "./services/dependencies";
import { ApprovalGrantService, TApprovalGrantService } from "./services/grants/service";
import { ApprovalContext, TApprovalsPoolStores } from "./services/helpers/approval-context";
import { LegacyPorts } from "./services/helpers/legacy-ports";
import { RequestDecorator } from "./services/helpers/request-decorator";
import { ReviewChecks } from "./services/helpers/review-checks";
import { ApprovalLifecycleService, TApprovalLifecycleService } from "./services/lifecycle/service";
import { ApprovalPolicyService, TApprovalPolicyService } from "./services/policies/service";
import { ApprovalRequestService, TApprovalRequestService } from "./services/requests/service";
import { ApprovalTypeRegistry } from "./services/type-registry/registry";

export {
  ApprovalAccessStatus,
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApproverType,
  CertRequestPolicyOperation,
  EnforcementLevel,
  PolicyManagementAction
} from "./models/enums";
export type {
  TAccessStatus,
  TApprovalActor,
  TApprovalApprover,
  TApprovalGrantSpec,
  TApprovalGrantView,
  TApprovalNotification,
  TApprovalPolicyView,
  TApprovalReads,
  TApprovalRequestView,
  TApprovalScope,
  TApprovalType,
  TAutoApprovalDevice
} from "./services/dependencies";

export type {
  TApprovalPolicyService,
  TApprovalPolicyTransaction,
  TPolicyChangesInput
} from "./services/policies/service";
export type { TApprovalRequestService, TPreApproveInput } from "./services/requests/service";
export type { TApprovalAccessService, TApproverRoster, TAccessStatusResult } from "./services/access/service";
export type { TApprovalDecisionService } from "./services/decisions/service";
export type { TApprovalGrantService, TApprovalGrantTransaction } from "./services/grants/service";
export type { TApprovalLifecycleService, TApprovalLifecycleTransaction } from "./services/lifecycle/service";
export type {
  TApprovalNotifier,
  TApprovalsLegacyPorts,
  TAutoApprovalEngine,
  TAutoApprovalEvidence
} from "./services/dependencies";

export type TApprovalsDeps = (
  | { db: TDbClient }
  // Tests pass in-memory stores instead.
  | { transactionRunner: TTransactionRunner<TApprovalsStores>; stores: TApprovalsPoolStores }
) & {
  eventEmitterService: TEventEmitterService;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  groupService: Pick<TGroupService, "findUserGroupsInOrg" | "findGroupsByIds">;
  groupMemberService: Pick<TGroupMemberService, "listUserIdsByGroupIds">;
  membershipService: Pick<TMembershipService, "listMembers" | "within">;
  userService: Pick<TUserService, "listUsersByIds">;
  now?: () => Date;
};

const buildStoreAccess = (db: TDbClient) => ({
  transactionRunner: new TransactionRunner<TApprovalsStores>(db, (trx, locks) => {
    const connection = singleStoreConnection(trx);
    return {
      approvalPolicyStore: new ApprovalPolicyStore(connection),
      approvalRequestStore: new ApprovalRequestStore(connection),
      approvalGrantStore: new ApprovalGrantStore(connection),
      autoApprovalConfigStore: new AutoApprovalConfigStore(connection),
      locks: new PostgresApprovalsLocks(trx, locks)
    };
  }),
  stores: {
    approvalPolicyStore: new ApprovalPolicyStore(poolStoreConnection(db)),
    approvalRequestStore: new ApprovalRequestStore(poolStoreConnection(db)),
    approvalGrantStore: new ApprovalGrantStore(poolStoreConnection(db)),
    autoApprovalConfigStore: new AutoApprovalConfigStore(poolStoreConnection(db))
  }
});

// "Someone has to approve this before it happens", for every product: policies, requests, their steps and decisions,
// grants and break-glass. A product plugs in through a TApprovalType (and a TApprovalScope for a scope of its own)
// registered here before start(). Depends on Access Control and User Accounts (approvers), Organizations and
// Projects (permissions) and Events (the outbox).
export class ApprovalsModule {
  readonly approvalPolicyService: TApprovalPolicyService;

  readonly approvalRequestService: TApprovalRequestService;

  readonly approvalDecisionService: TApprovalDecisionService;

  readonly approvalGrantService: TApprovalGrantService;

  readonly approvalLifecycleService: TApprovalLifecycleService;

  readonly approvalAccessService: TApprovalAccessService;

  readonly privilegeGrantsDeletedConsumer: TEventConsumer<unknown>;

  // What an approval type's hooks read, for a product service that needs the same view.
  readonly reads: TApprovalReads;

  private readonly registry = new ApprovalTypeRegistry();

  private readonly legacyPorts = new LegacyPorts();

  private started = false;

  constructor(deps: TApprovalsDeps) {
    const { transactionRunner, stores } = "db" in deps ? buildStoreAccess(deps.db) : deps;
    const context = new ApprovalContext({
      stores,
      registry: this.registry,
      legacyPorts: this.legacyPorts,
      eventEmitterService: deps.eventEmitterService,
      orgPermissionService: deps.orgPermissionService,
      projectPermissionService: deps.projectPermissionService,
      groupService: deps.groupService,
      groupMemberService: deps.groupMemberService,
      membershipService: deps.membershipService,
      userService: deps.userService,
      now: deps.now ?? (() => new Date())
    });
    const decorator = new RequestDecorator(stores, context);
    const reviewChecks = new ReviewChecks(context);

    this.reads = context.reads;
    this.approvalPolicyService = new ApprovalPolicyService(transactionRunner, stores, context);
    this.approvalRequestService = new ApprovalRequestService(
      transactionRunner,
      stores,
      context,
      decorator,
      reviewChecks
    );
    this.approvalDecisionService = new ApprovalDecisionService(
      transactionRunner,
      stores,
      context,
      decorator,
      reviewChecks
    );
    this.approvalGrantService = new ApprovalGrantService(transactionRunner, stores, context);
    this.approvalLifecycleService = new ApprovalLifecycleService(transactionRunner, stores, context);
    this.approvalAccessService = new ApprovalAccessService(stores, context);
    this.privilegeGrantsDeletedConsumer = new PrivilegeGrantsDeletedConsumer(this.approvalLifecycleService);
  }

  registerLegacyPorts(ports: TApprovalsLegacyPorts): void {
    this.legacyPorts.register(ports);
  }

  findType(type: string): TApprovalType | undefined {
    return this.registry.find(type);
  }

  // Products register before start(), which seals the registry.
  registerType(type: TApprovalType): void {
    this.registry.register(type);
  }

  registerScope(scope: TApprovalScope): void {
    this.registry.registerScope(scope);
  }

  start(): void {
    if (this.started) throw new Error("Approvals was already started");
    this.legacyPorts.assertRegistered();
    this.registry.seal();
    this.started = true;
  }
}
