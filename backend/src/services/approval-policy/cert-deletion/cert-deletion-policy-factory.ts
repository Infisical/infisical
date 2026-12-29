import { ApprovalPolicyType, TApprovalScope, TApprovalType } from "@app/domains/platform/approvals/ce/module";
import { TCertificateServiceFactory } from "@app/services/certificate/certificate-service";

import {
  certificateActionApprovalType,
  TApplicationApproverChecksDep
} from "../pki-approvers/application-policy-checks";

type TCertDeletionApprovalResourceDep = TApplicationApproverChecksDep & {
  certificateService: Pick<TCertificateServiceFactory, "deleteApprovedCertificate">;
  applicationScope: TApprovalScope;
};

export const certDeletionApprovalResourceFactory = ({
  certificateService,
  applicationScope,
  ...approverCheckDeps
}: TCertDeletionApprovalResourceDep): TApprovalType =>
  certificateActionApprovalType(approverCheckDeps, ApprovalPolicyType.CertDeletion, {
    applicationScope,
    runAfterCommit: (request, _actor, _reads, reportFailure) =>
      certificateService.deleteApprovedCertificate(request, reportFailure)
  });
