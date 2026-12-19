import { ApprovalPolicyType, TApprovalType } from "@app/domains/platform/approvals/ce/module";
import { TCertificateServiceFactory } from "@app/services/certificate/certificate-service";

import {
  applicationApproverChecksFactory,
  TApplicationApproverChecksDep
} from "../pki-approvers/application-policy-checks";
import { buildCertificateActionNotification } from "../pki-approvers/certificate-action-notification";

type TCertRevocationApprovalResourceDep = TApplicationApproverChecksDep & {
  certificateService: Pick<TCertificateServiceFactory, "revokeApprovedCertificate">;
};

export const certRevocationApprovalResourceFactory = ({
  certificateService,
  ...approverCheckDeps
}: TCertRevocationApprovalResourceDep): TApprovalType => ({
  type: ApprovalPolicyType.CertRevocation,

  ...applicationApproverChecksFactory(approverCheckDeps, ApprovalPolicyType.CertRevocation),

  buildNotification: buildCertificateActionNotification(ApprovalPolicyType.CertRevocation),

  postApprovalRoutine: async (request, _actor, _reads, reportFailure) => {
    await certificateService.revokeApprovedCertificate(request, reportFailure);
  }
});
