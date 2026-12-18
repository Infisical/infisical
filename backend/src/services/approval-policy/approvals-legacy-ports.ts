import type {
  TApprovalsLegacyPorts,
  TApprovalSlackDecisionLegacyPorts,
  TDelegatedApprovalLegacyPorts
} from "@app/domains/platform/approvals/ce/module";
import { evaluateDevicePosture } from "@app/ee/services/pam-device-posture/pam-device-posture-fns";
import { TAiServiceFactory } from "@app/services/ai/ai-service";

// Declared exception: the AI judge and PAM's device posture rules stay in legacy code until
// they move into a domain, and the Approvals domain reaches them only through these ports, as do delegated
// approval's legacy needs.
export const buildApprovalsLegacyPorts = ({
  aiService,
  delegatedApproval,
  slackDecisions
}: {
  aiService: Pick<TAiServiceFactory, "getOrgAiModel" | "runJudge">;
  delegatedApproval: TDelegatedApprovalLegacyPorts;
  slackDecisions: TApprovalSlackDecisionLegacyPorts;
}): TApprovalsLegacyPorts => ({
  aiJudge: {
    getOrgAiModel: (orgId) => aiService.getOrgAiModel(orgId),
    runJudge: (args) => aiService.runJudge(args)
  },
  devicePostureJudge: (policy, facts) =>
    evaluateDevicePosture(
      policy as Parameters<typeof evaluateDevicePosture>[0],
      facts as Parameters<typeof evaluateDevicePosture>[1]
    ),
  delegatedApproval,
  slackDecisions
});
