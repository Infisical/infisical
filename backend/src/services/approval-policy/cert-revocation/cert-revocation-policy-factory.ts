import { ApprovalPolicyType, TApprovalScope, TApprovalType } from "@app/domains/platform/approvals/ce/module";
import { TCertificateServiceFactory } from "@app/services/certificate/certificate-service";

import {
  certificateActionApprovalType,
  TApplicationApproverChecksDep
} from "../pki-approvers/application-policy-checks";

type TCertRevocationApprovalResourceDep = TApplicationApproverChecksDep & {
  certificateService: Pick<TCertificateServiceFactory, "revokeApprovedCertificate">;
  applicationScope: TApprovalScope;
};

export const certRevocationApprovalResourceFactory = ({
  certificateService,
  applicationScope,
  ...approverCheckDeps
}: TCertRevocationApprovalResourceDep): TApprovalType =>
  certificateActionApprovalType(approverCheckDeps, ApprovalPolicyType.CertRevocation, {
    applicationScope,
    runAfterCommit: (request, _actor, _reads, reportFailure) =>
      certificateService.revokeApprovedCertificate(request, reportFailure)
  });
