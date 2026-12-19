import { TActorContext } from "@app/domains/lib/actor-context";
import { ApprovalAccessStatus } from "@app/domains/platform/approvals/ce/module";
import { OrgServiceActor } from "@app/lib/types";

import { ApproverType } from "./approval-policy-enums";

export type TApprovalActor = Pick<OrgServiceActor, "id" | "type" | "authMethod" | "orgId">;

// Also carries the actor context the service's own permission checks need. req.actor is one; without a
// request, build one with toApprovalActorContext.
export type TApprovalActorContext = TApprovalActor & TActorContext;

export interface ApprovalPolicyStep {
  name?: string | null;
  requiredApprovals: number;
  notifyApprovers?: boolean | null;
  approvers: {
    type: ApproverType;
    id: string;
  }[];
}

export { ApprovalAccessStatus };

export type TApprovalRequestSubjectMetadata = {
  certificateRequestId?: string;
  certificateId?: string;
  certificateName?: string;
  commonName?: string;
  profileName?: string;
  signerId?: string;
  signerName?: string;
};
