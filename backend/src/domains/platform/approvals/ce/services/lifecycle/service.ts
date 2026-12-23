import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { chunkArray } from "@app/lib/fn";

import { ApprovalGrant } from "../../models/approval-grant";
import { TApprovalRequestRecord } from "../../models/approval-request";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus
} from "../../models/enums";
import {
  TApprovalGrantSpec,
  TApprovalGrantView,
  TApprovalsStores,
  TApproverSubjectFilter,
  TUserApproversInScopes
} from "../dependencies";
import { ApprovalContext, TApprovalsPoolStores } from "../helpers/approval-context";
import { runAfterRevoke } from "../helpers/grant-outcome";

const EXPIRE_BATCH_SIZE = 500;
const EXPIRE_MAX_BATCHES = 20;
const REVOKE_BATCH_SIZE = 500;

export type TReapSubjectInput = { projectId: string; inputs: unknown; actorId: string; reason: string };

// Run inside the owning product's transaction when it deletes a scope or subject.
export type TApprovalLifecycleTransaction = {
  // Deletes the scope's policy and cancels its pending requests.
  reapScope(policyType: ApprovalPolicyType, scopeType: ApprovalPolicyScope, scopeId: string): Promise<void>;
  // Deletes policies and requests outright, for a resource deleted with its history (a code signing signer). Grants
  // stay, with no request.
  purgeScope(policyType: ApprovalPolicyType, scopeType: ApprovalPolicyScope, scopeId: string): Promise<void>;
  // Same, for every type in the scope (a PKI Application).
  purgeScopeOfAllTypes(scopeType: ApprovalPolicyScope, scopeId: string): Promise<void>;
  // Pending requests keep the approvers they were raised with.
  removeApprover(subject: TApproverSubjectFilter): Promise<void>;
  removeBypasser(subject: TApproverSubjectFilter): Promise<void>;
  removeUserApprovers(input: TUserApproversInScopes & { projectIds: string[] }): Promise<void>;
  removeUsersFromPoliciesInOrgs(input: TUserApproversInScopes & { orgIds: string[] }): Promise<void>;
  // Returns grant revocation follow-ups for the caller to run after its own commit.
  reapSubject(policyType: ApprovalPolicyType, input: TReapSubjectInput): Promise<() => Promise<void>>;
  // Returns the revoked grants so the product can undo their access in the same transaction.
  deletePolicy(policyId: string, input: { revokedByUserId: string | null }): Promise<TApprovalGrantView[]>;
  // Lock this before any other row for the request.
  lockRequest(requestId: string): Promise<TApprovalRequestRecord | null>;
  // False when the request was no longer pending.
  closePendingRequest(
    requestId: string,
    status: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired
  ): Promise<boolean>;
  // For when Access Control just deleted the privileges these grants created, in this transaction.
  revokeGrantsOfDeletedPrivileges(grantIds: string[]): Promise<void>;
  // The caller locks the request first and calls applyGrantWithin in the same transaction.
  closeByDelegate(
    requestId: string,
    input: {
      decision: ApprovalRequestStatus.Approved | ApprovalRequestStatus.Rejected;
      grant: TApprovalGrantSpec | null;
    }
  ): Promise<{ request: TApprovalRequestRecord; grant: TApprovalGrantView | null }>;
};

export type TApprovalLifecycleService = {
  within(tx: TTransaction): TApprovalLifecycleTransaction;
  // Never throws. Takes only the request's id and type and reads the rest, so any copy of it works.
  notifyApprovedActionFailed(request: { id: string; type: string }, failureReason: string): Promise<void>;
  expireOverdueRequests(): Promise<number>;
  expireRequestIfOverdue(requestId: string): Promise<void>;
  // The caller authorizes it. Null when the request is gone or no longer pending.
  cancelPendingRequest(requestId: string): Promise<TApprovalRequestRecord | null>;
  // Reads already treat these grants as expired; this just catches the stored status up.
  expireOverdueGrants(): Promise<number>;
};

export class ApprovalLifecycleService implements TApprovalLifecycleService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext
  ) {}

  within(tx: TTransaction): TApprovalLifecycleTransaction {
    const transactionRunner = this.transactionRunner.within(tx);
    return {
      reapScope: (policyType, scopeType, scopeId) => this.reapScope(transactionRunner, policyType, scopeType, scopeId),
      reapSubject: (policyType, input) => this.reapSubject(transactionRunner, policyType, input),
      purgeScope: (policyType, scopeType, scopeId) =>
        transactionRunner.run(async ({ stores }) => {
          const scope = { type: policyType, scopeType, scopeId };
          await stores.approvalRequestStore.deleteInScope(scope);
          await stores.approvalPolicyStore.deleteInScope(scope);
        }),
      purgeScopeOfAllTypes: (scopeType, scopeId) =>
        transactionRunner.run(async ({ stores }) => {
          await stores.approvalRequestStore.deleteInScope({ scopeType, scopeId });
          await stores.approvalPolicyStore.deleteInScope({ scopeType, scopeId });
        }),
      removeApprover: (subject) =>
        transactionRunner.run(({ stores }) => stores.approvalPolicyStore.removeStepApprover(subject)),
      removeBypasser: (subject) =>
        transactionRunner.run(({ stores }) => stores.approvalPolicyStore.removeBypasser(subject)),
      removeUserApprovers: (input) =>
        transactionRunner.run(({ stores }) => stores.approvalPolicyStore.removeUserStepApprovers(input)),
      removeUsersFromPoliciesInOrgs: (input) =>
        transactionRunner.run(async ({ stores }) => {
          await stores.approvalPolicyStore.removeUserStepApproversInOrgs(input);
          await stores.approvalPolicyStore.removeUserBypassersInOrgs(input);
        }),
      deletePolicy: (policyId, { revokedByUserId }) =>
        transactionRunner.run(async ({ stores }) => {
          const cancelled = await stores.approvalRequestStore.closePending(
            { policyId },
            ApprovalRequestStatus.Cancelled
          );
          await this.context.emitWithin(tx, ApprovalRequestClosure.Cancelled, cancelled);
          await stores.approvalRequestStore.closeOpenByPolicy(policyId);
          const revoked = await this.revokeStillActive(
            stores,
            await stores.approvalGrantStore.listActiveByPolicy(policyId),
            revokedByUserId,
            null
          );
          await stores.approvalPolicyStore.deleteById(policyId);
          return revoked.map((grant) => grant.toJSON());
        }),
      lockRequest: (requestId) =>
        transactionRunner.run(
          async ({ stores }) => (await stores.approvalRequestStore.findByIdForUpdate(requestId))?.toJSON() ?? null
        ),
      closePendingRequest: (requestId, status) =>
        transactionRunner.run(async ({ stores }) => {
          const request = await stores.approvalRequestStore.findByIdForUpdate(requestId);
          if (!request?.isPending) return false;
          const now = this.context.now();
          if (status === ApprovalRequestStatus.Expired) request.expire(now);
          else request.cancel();
          const closed = await stores.approvalRequestStore.save(request);
          await this.context.emitWithin(
            tx,
            status === ApprovalRequestStatus.Expired
              ? ApprovalRequestClosure.Expired
              : ApprovalRequestClosure.Cancelled,
            [closed]
          );
          return true;
        }),
      revokeGrantsOfDeletedPrivileges: (grantIds) =>
        transactionRunner.run(async ({ stores }) => {
          const now = this.context.now();
          for (const chunk of chunkArray(grantIds, REVOKE_BATCH_SIZE)) {
            // eslint-disable-next-line no-await-in-loop
            await stores.approvalGrantStore.revokeActiveByIds(chunk, now);
          }
        }),
      closeByDelegate: (requestId, { decision, grant: spec }) =>
        transactionRunner.run(async ({ stores }) => {
          const request = await stores.approvalRequestStore.findByIdForUpdate(requestId);
          if (!request) throw new EntityNotFoundError({ message: "Request not found" });
          request.closeByDelegate(decision);
          const closed = await stores.approvalRequestStore.save(request);
          const grant = spec
            ? await stores.approvalGrantStore.create(ApprovalGrant.issue(spec, closed, null, this.context.now()))
            : null;
          await this.context.emitWithin(
            tx,
            decision === ApprovalRequestStatus.Approved
              ? ApprovalNotificationEvent.Approved
              : ApprovalNotificationEvent.Rejected,
            [closed]
          );
          return { request: closed.toJSON(), grant: grant?.toJSON() ?? null };
        })
    };
  }

  async expireRequestIfOverdue(requestId: string) {
    await this.transactionRunner.run(async ({ stores, tx }) => {
      const request = await stores.approvalRequestStore.findByIdForUpdate(requestId);
      if (!request?.isPending || !request.isExpired(this.context.now())) return;
      request.expire(this.context.now());
      await this.context.emitWithin(tx, ApprovalRequestClosure.Expired, [
        await stores.approvalRequestStore.save(request)
      ]);
    });
  }

  async cancelPendingRequest(requestId: string) {
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const request = await stores.approvalRequestStore.findByIdForUpdate(requestId);
      if (!request?.isPending) return null;
      request.cancel();
      const cancelled = await stores.approvalRequestStore.save(request);
      await this.context.emitWithin(tx, ApprovalRequestClosure.Cancelled, [cancelled]);
      return cancelled.toJSON();
    });
  }

  notifyApprovedActionFailed(request: { id: string; type: string }, failureReason: string) {
    return this.context.notifyApprovedActionFailed(request, failureReason);
  }

  expireOverdueGrants() {
    return this.transactionRunner.run(({ stores }) => stores.approvalGrantStore.expireOverdue(this.context.now()));
  }

  async expireOverdueRequests() {
    let total = 0;
    for (let batch = 0; batch < EXPIRE_MAX_BATCHES; batch += 1) {
      // eslint-disable-next-line no-await-in-loop -- each batch commits before the next one starts
      const count = await this.transactionRunner.run(async ({ stores, tx }) => {
        const expired = await stores.approvalRequestStore.closeOverdue(EXPIRE_BATCH_SIZE);
        await this.context.emitWithin(tx, ApprovalRequestClosure.Expired, expired);
        return expired.length;
      });
      total += count;
      if (count < EXPIRE_BATCH_SIZE) break;
    }
    return total;
  }

  private reapScope(
    transactionRunner: TTransactionRunner<TApprovalsStores>,
    policyType: ApprovalPolicyType,
    scopeType: ApprovalPolicyScope,
    scopeId: string
  ) {
    return transactionRunner.run(async ({ stores, tx }) => {
      const policy = await stores.approvalPolicyStore.findOneInScope({ type: policyType, scopeType, scopeId });
      if (policy) await stores.approvalPolicyStore.deleteById(policy.id);

      const cancelled = await stores.approvalRequestStore.closePending(
        { type: policyType, scopeType, scopeId },
        ApprovalRequestStatus.Cancelled
      );
      await this.context.emitWithin(tx, ApprovalRequestClosure.Cancelled, cancelled);
    });
  }

  // A grant another writer closed since it was read (expired, revoked) has nothing left to revoke, so it is skipped
  // rather than failing the caller.
  private async revokeStillActive(
    stores: Pick<TApprovalsStores, "approvalGrantStore">,
    grants: ApprovalGrant[],
    revokedBy: string | null,
    reason: string | null
  ): Promise<ApprovalGrant[]> {
    const revoked: ApprovalGrant[] = [];
    for (const grant of grants) {
      grant.revoke(revokedBy, reason, this.context.now());
      try {
        // eslint-disable-next-line no-await-in-loop
        revoked.push(await stores.approvalGrantStore.save(grant));
      } catch (error) {
        if (!(error instanceof StateConflictError)) throw error;
      }
    }
    return revoked;
  }

  private reapSubject(
    transactionRunner: TTransactionRunner<TApprovalsStores>,
    policyType: ApprovalPolicyType,
    { projectId, inputs, actorId, reason }: TReapSubjectInput
  ) {
    const type = this.context.type(policyType);
    const { outcome } = type;
    const matches = (payload: unknown) => outcome.kind === "grant" && outcome.matches(payload, inputs);

    return transactionRunner.run(async ({ stores, tx }) => {
      const pending = await stores.approvalRequestStore.list({
        type: policyType,
        projectId,
        status: ApprovalRequestStatus.Pending
      });
      const staleIds = pending.filter((request) => matches(request.payload)).map((request) => request.id);
      if (staleIds.length > 0) {
        const cancelled = await stores.approvalRequestStore.closePending(
          { ids: staleIds },
          ApprovalRequestStatus.Cancelled
        );
        await this.context.emitWithin(tx, ApprovalRequestClosure.Cancelled, cancelled);
      }

      const activeGrants = await stores.approvalGrantStore.list({
        type: policyType,
        projectId,
        status: ApprovalRequestGrantStatus.Active
      });

      const revoked = await this.revokeStillActive(
        stores,
        activeGrants.filter((candidate) => matches(candidate.attributes)),
        actorId,
        reason
      );

      return async () => {
        for (const grant of revoked) {
          // eslint-disable-next-line no-await-in-loop
          await runAfterRevoke(type, { grant: grant.toJSON(), actorId });
        }
      };
    });
  }
}
