import { ApprovalPolicyType, TApprovalType } from "@app/domains/platform/approvals/ce/module";
import { TCertificateServiceFactory } from "@app/services/certificate/certificate-service";

import {
  applicationApproverChecksFactory,
  TApplicationApproverChecksDep
} from "../pki-approvers/application-policy-checks";
import { buildCertificateActionNotification } from "../pki-approvers/certificate-action-notification";

type TCertDeletionApprovalResourceDep = TApplicationApproverChecksDep & {
  certificateService: Pick<TCertificateServiceFactory, "deleteApprovedCertificate">;
};

export const certDeletionApprovalResourceFactory = ({
  certificateService,
  ...approverCheckDeps
}: TCertDeletionApprovalResourceDep): TApprovalType => ({
  type: ApprovalPolicyType.CertDeletion,

  ...applicationApproverChecksFactory(approverCheckDeps, ApprovalPolicyType.CertDeletion),

  buildNotification: buildCertificateActionNotification(ApprovalPolicyType.CertDeletion),

  postApprovalRoutine: async (request, _actor, _reads, reportFailure) => {
    await certificateService.deleteApprovedCertificate(request, reportFailure);
  }
});
