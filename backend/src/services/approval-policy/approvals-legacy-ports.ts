import type {
  TApprovalsLegacyPorts,
  TApprovalSlackDecisionLegacyPorts,
  TDelegatedApprovalLegacyPorts
} from "@app/domains/platform/approvals/ce/module";

// Declared exception: what delegated approval and Slack decisions need still lives in legacy code, so Approvals reaches it
// only through these ports.
export const buildApprovalsLegacyPorts = ({
  delegatedApproval,
  slackDecisions
}: {
  delegatedApproval: TDelegatedApprovalLegacyPorts;
  slackDecisions: TApprovalSlackDecisionLegacyPorts;
}): TApprovalsLegacyPorts => ({
  delegatedApproval,
  slackDecisions
});
