import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";

import {
  ApprovalRequest,
  TApprovalRequestRecord,
  TLiveApprovers,
  TOpenApprovalRequestInput,
  TReviewShortfall
} from "../../models/approval-request";
import { getClaimedAutoApprovalRecords } from "../../models/auto-approval-rules";
import { TAutoApprovalEvidence } from "../../models/auto-approval-types";
import { ApproverType, ApprovalRequestApprovalDecision } from "../../models/enums";
import { TStepDecisionRecord } from "../../models/request-step";
import { Requester } from "../../models/requester";
import { TApprovalsStores, TLinkedRecord } from "../dependencies";
import { ApprovalContext, TApprovalsPoolStores } from "../helpers/approval-context";

export type TOpenRevisableRequestInput = Omit<TOpenApprovalRequestInput, "requester" | "payload"> & {
  requesterUserId?: string | null;
  machineIdentityId?: string | null;
  requesterName: string;
  requesterEmail: string;
  requestData: unknown;
};

export type TRevisableReviewInput = {
  userId: string;
  decision: ApprovalRequestApprovalDecision;
  comment?: string | null;
};

export type TRevisableReviewTransaction = {
  openRequest(input: TOpenRevisableRequestInput): Promise<TApprovalRequestRecord>;
  // The caller decided the user may review the request.
  review(requestId: string, input: TRevisableReviewInput): Promise<TStepDecisionRecord>;
  merge(requestId: string): Promise<TApprovalRequestRecord>;
  close(requestId: string): Promise<TApprovalRequestRecord>;
  reopen(requestId: string): Promise<TApprovalRequestRecord>;
  // Claims the records an approving rule linked, refusing one another request on the policy already used.
  recordAutoApproval(requestId: string, evidence: TAutoApprovalEvidence): Promise<TApprovalRequestRecord>;
};

// Requests under revisable review (secret change): reviewers can change their minds, a rejection leaves the request
// open, and the reviews are judged when the requester merges, against the approvers eligible then.
export type TApprovalRevisableReviewService = {
  within(tx: TTransaction): TRevisableReviewTransaction;
  // Resolves each step's groups to their current members, so a reviewer who left one no longer counts.
  liveApproversOf(request: Pick<TApprovalRequestRecord, "steps">): Promise<TLiveApprovers>;
  reviewShortfall(request: TApprovalRequestRecord, liveApprovers: TLiveApprovers): TReviewShortfall | null;
  // For the auto-approval engine: whether a request on the policy a rule approved already linked the record.
  isAutoApprovalRecordUsed(record: TLinkedRecord, options?: TReadOptions): Promise<boolean>;
};

export class ApprovalRevisableReviewService implements TApprovalRevisableReviewService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext
  ) {}

  within(tx: TTransaction): TRevisableReviewTransaction {
    const runner = this.transactionRunner.within(tx);
    const change = (requestId: string, apply: (request: ApprovalRequest) => void) =>
      runner.run(async ({ stores }) => {
        const request = await stores.approvalRequestStore.findByIdForUpdate(requestId);
        if (!request) throw new EntityNotFoundError({ message: "Request not found" });
        apply(request);
        return (await stores.approvalRequestStore.save(request)).toJSON();
      });

    return {
      openRequest: (input) =>
        runner.run(async ({ stores }) => {
          const request = ApprovalRequest.openForRevision(
            {
              projectId: input.projectId,
              organizationId: input.organizationId,
              policy: input.policy,
              requester: Requester.create({
                requesterId: input.requesterUserId ?? null,
                machineIdentityId: input.machineIdentityId ?? null,
                requesterName: input.requesterName,
                requesterEmail: input.requesterEmail
              }),
              payload: input.requestData,
              justification: input.justification,
              expiresAt: input.expiresAt
            },
            this.context.now()
          );
          return (await stores.approvalRequestStore.create(request)).toJSON();
        }),
      review: (requestId, { userId, decision, comment }) =>
        runner.run(async ({ stores }) => {
          const request = await stores.approvalRequestStore.findByIdForUpdate(requestId);
          if (!request) throw new EntityNotFoundError({ message: "Request not found" });
          const recorded = request.review(userId, decision, comment, this.context.now());
          const saved = await stores.approvalRequestStore.save(request);
          const stored = saved.steps.flatMap((step) => step.approvals).find((approval) => approval.id === recorded.id);
          return stored ?? recorded;
        }),
      merge: (requestId) => change(requestId, (request) => request.merge()),
      close: (requestId) => change(requestId, (request) => request.close()),
      reopen: (requestId) => change(requestId, (request) => request.reopen()),
      recordAutoApproval: (requestId, evidence) =>
        runner.run(async ({ stores }) => {
          const request = await stores.approvalRequestStore.findByIdForUpdate(requestId);
          if (!request?.policyId) throw new EntityNotFoundError({ message: "Request not found" });
          const { policyId } = request;
          const claimed = evidence.approvedByRuleId ? getClaimedAutoApprovalRecords(evidence) : [];
          if (claimed.length) {
            await stores.locks.linkedRecords(policyId, claimed);
            const used = await Promise.all(
              claimed.map(async (record) =>
                (await stores.approvalRequestStore.hasAutoApprovedRequestLinkingRecord({
                  policyId,
                  connectionId: record.connectionId,
                  subject: record.subject,
                  stableId: record.stableId,
                  recordId: record.id
                }))
                  ? record
                  : null
              )
            );
            const taken = used.find(Boolean);
            if (taken) {
              throw new RuleViolationError({ message: `${taken.label} ${taken.id} was just used for another request` });
            }
          }
          request.recordAutoApproval(evidence, this.context.now());
          return (await stores.approvalRequestStore.save(request)).toJSON();
        })
    };
  }

  async liveApproversOf(request: Pick<TApprovalRequestRecord, "steps">): Promise<TLiveApprovers> {
    const groupIds = [
      ...new Set(
        request.steps.flatMap((step) =>
          step.approvers.filter((approver) => approver.type === ApproverType.Group).map((approver) => approver.id)
        )
      )
    ];
    const members = await this.context.listGroupMemberIds(groupIds);
    return new Map(
      request.steps.map((step) => [
        step.id,
        new Set(
          step.approvers.flatMap((approver) =>
            approver.type === ApproverType.Group ? (members.get(approver.id) ?? []) : [approver.id]
          )
        )
      ])
    );
  }

  // eslint-disable-next-line class-methods-use-this
  reviewShortfall(request: TApprovalRequestRecord, liveApprovers: TLiveApprovers): TReviewShortfall | null {
    return ApprovalRequest.restore(request).reviewShortfall(liveApprovers);
  }

  isAutoApprovalRecordUsed(record: TLinkedRecord, options?: TReadOptions): Promise<boolean> {
    return this.stores.approvalRequestStore.hasAutoApprovedRequestLinkingRecord(record, options);
  }
}
