import { ApproverType } from "@app/domains/platform/approvals/ce/module";

export interface ApprovalPolicyStep {
  name?: string | null;
  requiredApprovals: number;
  notifyApprovers?: boolean | null;
  approvers: {
    type: ApproverType;
    id: string;
  }[];
}

export type TApprovalRequestSubjectMetadata = {
  certificateRequestId?: string;
  certificateId?: string;
  certificateName?: string;
  commonName?: string;
  profileName?: string;
  signerId?: string;
  signerName?: string;
};
