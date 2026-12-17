import { TDelegatedApprovalRequests } from "@app/db/schemas";
import { TApprovalLifecycleService, TApprovalReads } from "@app/domains/platform/approvals/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { TDelegatedApprovalRequestDALFactory } from "@app/services/delegated-approval/delegated-approval-request-dal";

import { DelegatedApprovalCallbackEvent } from "./delegated-approval-callback-enums";

export type TDelegatedApprovalCallbackServiceFactoryDep = {
  delegatedApprovalRequestDAL: Pick<
    TDelegatedApprovalRequestDALFactory,
    | "claimDecisionRead"
    | "findById"
    | "findByProviderRequestId"
    | "primaryNode"
    | "transaction"
    | "update"
    | "updateWithDetails"
  >;
  approvalReads: Pick<TApprovalReads, "findRequest">;
  approvalLifecycleService: Pick<TApprovalLifecycleService, "within">;
  kmsDataKeyService: TKmsDataKeyService;
  eventEmitter: Pick<TEventEmitter, "emit">;
};

export type TGetOrIssueCallbackTokenDTO = {
  delegatedRequest: Pick<TDelegatedApprovalRequests, "id" | "requestId" | "encryptedCallbackToken">;
};

export type THandleDelegatedApprovalCallbackDTO = {
  token: string | undefined;
  event: DelegatedApprovalCallbackEvent;
  externalId: string;
};
