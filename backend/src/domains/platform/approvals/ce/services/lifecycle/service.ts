import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { chunkArray } from "@app/lib/fn";
import { logger } from "@app/lib/logger";

import { ApprovalGrant } from "../../models/approval-grant";
import { TApprovalRequestRecord } from "../../models/approval-request";
import { BypassReason } from "../../models/bypass-reason";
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

const EXPIRE_BATCH_SIZE = 500;
const EXPIRE_MAX_BATCHES = 20;
const REVOKE_BATCH_SIZE = 500;

export type TReapSubjectInput = { projectId: string; inputs: unknown; actorId: string; reason: string };

// What a product that owns an approval scope or subject runs inside its own transaction when it deletes one.
export type TApprovalLifecycleTransaction = {
  // Deletes the scope's policy and cancels its pending requests.
  reapScope(policyType: ApprovalPolicyType, scopeType: ApprovalPolicyScope, scopeId: string): Promise<void>;
  // Deletes the scope's policies and requests outright, for a resource deleted with its history (a code signing
  // signer). Grants stay, with no request.
  purgeScope(policyType: ApprovalPolicyType, scopeType: ApprovalPolicyScope, scopeId: string): Promise<void>;
  // The same for every type with policies in the scope (a PKI Application).
  purgeScopeOfAllTypes(scopeType: ApprovalPolicyScope, scopeId: string): Promise<void>;
  // Take a user or group that left a project, or lost the role to approve, off its policies' steps or bypass lists.
  // Their pending requests keep the approvers they were raised with.
  removeApprover(subject: TApproverSubjectFilter): Promise<void>;
  removeBypasser(subject: TApproverSubjectFilter): Promise<void>;
  removeUserApprovers(input: TUserApproversInScopes & { projectIds: string[] }): Promise<void>;
  // Takes the users off the steps, then the bypass lists, of the policies in the orgs' projects.
  removeUsersFromPoliciesInOrgs(input: TUserApproversInScopes & { orgIds: string[] }): Promise<void>;
  // Cancels the pending requests and revokes the active grants for the thing the inputs name. Returns the grant
  // revocation follow-ups, which the caller runs after its own commit.
  reapSubject(policyType: ApprovalPolicyType, input: TReapSubjectInput): Promise<() => Promise<void>>;
  // For a product that decides its own requests: issues the grant for a request it approved in this transaction,
  // whose row it already holds locked. The caller runs the type's afterGrantIssued after its commit.
  issueGrant(
    request: { id: string },
    spec: TApprovalGrantSpec,
    breakGlass: { bypassReason: string } | null
  ): Promise<TApprovalGrantView>;
  // Deletes a policy a product authorized deleting: cancels its pending requests and revokes the active grants of
  // all its requests. Returns the revoked grants, for the product to undo their access in the same transaction.
  deletePolicy(policyId: string, input: { revokedByUserId: string | null }): Promise<TApprovalGrantView[]>;
  // Locks the request until the caller commits. Code that also locks other rows for the request locks this first.
  lockRequest(requestId: string): Promise<TApprovalRequestRecord | null>;
  // Closes the request the caller locked, if it is still pending. False when it was not.
  closePendingRequest(
    requestId: string,
    status: ApprovalRequestStatus.Cancelled | ApprovalRequestStatus.Expired
  ): Promise<boolean>;
  // Records a delegated approval system's decision on the pending request the caller locked, and issues the grant
  // the type prepared for an approval. The caller runs the type's afterGrantIssued after its commit.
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
  // For a caller whose post-approval routine failed after the approval committed. Never throws.
  // Takes only the request's identity, so a caller holding any copy of it can report; the rest is read here.
  notifyApprovedActionFailed(request: { id: string; type: string }, failureReason: string): Promise<void>;
  // Returns how many requests it expired.
  expireOverdueRequests(): Promise<number>;
  // Marks one pending request past its expiry as expired, for a product that found it so.
  expireRequestIfOverdue(requestId: string): Promise<void>;
  // Cancels one pending request a product authorized cancelling. Null when it is gone or no longer pending.
  cancelPendingRequest(requestId: string): Promise<TApprovalRequestRecord | null>;
  // Marks active grants past their expiry as expired; reads already treat them as expired. Returns how many.
  expireOverdueGrants(): Promise<number>;
  // Access Control deleted the privileges these grants created, so the access they recorded is gone.
  revokeGrantsOfDeletedPrivileges(grantIds: string[]): Promise<void>;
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
      issueGrant: (request, spec, breakGlass) =>
        transactionRunner.run(async ({ stores }) => {
          const stored = await stores.approvalRequestStore.findById(request.id);
          if (!stored) throw new EntityNotFoundError({ message: "Request not found" });
          const bypass = breakGlass ? BypassReason.parse(breakGlass.bypassReason) : null;
          const grant = await stores.approvalGrantStore.create(
            ApprovalGrant.issue(spec, stored, bypass, this.context.now())
          );
          return grant.toJSON();
        }),
      deletePolicy: (policyId, { revokedByUserId }) =>
        transactionRunner.run(async ({ stores }) => {
          const cancelled = await stores.approvalRequestStore.closePending(
            { policyId },
            ApprovalRequestStatus.Cancelled
          );
          await this.context.emitWithin(tx, ApprovalRequestClosure.Cancelled, cancelled);
          await stores.approvalRequestStore.closeOpenByPolicy(policyId);
          const requestIds = await stores.approvalRequestStore.listIdsByPolicy(policyId);
          const grants = await stores.approvalGrantStore.listByRequestIds(requestIds);
          const revoked: TApprovalGrantView[] = [];
          for (const grant of grants.filter((candidate) => candidate.status === ApprovalRequestGrantStatus.Active)) {
            grant.revoke(revokedByUserId, null, this.context.now());
            // eslint-disable-next-line no-await-in-loop
            revoked.push((await stores.approvalGrantStore.save(grant)).toJSON());
          }
          await stores.approvalPolicyStore.deleteById(policyId);
          return revoked;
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

  async revokeGrantsOfDeletedPrivileges(grantIds: string[]) {
    const now = this.context.now();
    for (const chunk of chunkArray(grantIds, REVOKE_BATCH_SIZE)) {
      // eslint-disable-next-line no-await-in-loop
      await this.transactionRunner.run(({ stores }) => stores.approvalGrantStore.revokeActiveByIds(chunk, now));
    }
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

  // Nothing waits on it, so it logs instead of throwing.
  async notifyApprovedActionFailed(request: { id: string; type: string }, failureReason: string) {
    try {
      const stored = await this.stores.approvalRequestStore.findById(request.id);
      if (!stored) return;
      await this.context.notify({
        event: ApprovalNotificationEvent.ApprovedActionFailed,
        request: stored.toJSON(),
        approvers: stored.allApprovers(),
        failureReason
      });
    } catch (err) {
      logger.error(
        err,
        `Failed to notify that an approved action failed [requestId=${request.id}] [type=${request.type}]`
      );
    }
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

  private reapSubject(
    transactionRunner: TTransactionRunner<TApprovalsStores>,
    policyType: ApprovalPolicyType,
    { projectId, inputs, actorId, reason }: TReapSubjectInput
  ) {
    const type = this.context.type(policyType);
    const matches = (payload: unknown) => Boolean(type.matchesInputs?.(payload, inputs));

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

      const revoked: ApprovalGrant[] = [];
      for (const grant of activeGrants.filter((candidate) => matches(candidate.attributes))) {
        grant.revoke(actorId, reason, this.context.now());
        try {
          // eslint-disable-next-line no-await-in-loop
          revoked.push(await stores.approvalGrantStore.save(grant));
        } catch (error) {
          // Another writer closed the grant since it was read, so there is nothing left to revoke.
          if (!(error instanceof StateConflictError)) throw error;
        }
      }

      return async () => {
        for (const grant of revoked) {
          // eslint-disable-next-line no-await-in-loop
          await type.afterGrantRevoked?.({ grant: grant.toJSON(), actorId });
        }
      };
    });
  }
}
