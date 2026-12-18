import type {
  TApprovalsLegacyPorts,
  TAutoApprovalEngine,
  TApprovalSlackDecisionLegacyPorts,
  TAutoApprovalEvidence,
  TDelegatedApprovalLegacyPorts
} from "@app/domains/platform/approvals/ce/module";

import { dispatchApprovalNotification, TApprovalNotificationDeps } from "./approval-notification-fns";
import { getClosestFailedRule, toAutoApprovalOutcome } from "./auto-approval/auto-approval-fns";
import { TAutoApprovalServiceFactory } from "./auto-approval/auto-approval-service";
import {
  AUTO_APPROVAL_UNUSED_CONSTRAINT,
  TAutoApprovalConfig,
  TAutoApprovalContext,
  TAutoApprovalEvidence as TLegacyAutoApprovalEvidence,
  TAutoApprovalInputValue,
  TParsedAutoApprovalInput,
  TStoredAutoApproval
} from "./auto-approval/auto-approval-types";

// The inputs an approval by this evidence claims: those a not-used-before condition of the approving rule checked.
const claimedRecords = (evidence: TAutoApprovalEvidence) => {
  const rule = evidence.rules.find((candidate) => candidate.id === evidence.approvedByRuleId);
  return evidence.inputs.filter((input) =>
    rule?.conditions.some(
      (condition) =>
        condition.constraint === AUTO_APPROVAL_UNUSED_CONSTRAINT &&
        condition.connectionId === input.connectionId &&
        condition.subject === input.subject
    )
  );
};

// Declared exception: auto-approval evaluation and approval notifications stay in legacy code until they move into
// the Approvals domain, which reaches them only through these ports, as do delegated approval's legacy needs.
export const buildApprovalsLegacyPorts = ({
  autoApprovalService,
  notificationDeps,
  delegatedApproval,
  slackDecisions
}: {
  autoApprovalService: TAutoApprovalServiceFactory;
  notificationDeps: TApprovalNotificationDeps;
  delegatedApproval: TDelegatedApprovalLegacyPorts;
  slackDecisions: TApprovalSlackDecisionLegacyPorts;
}): TApprovalsLegacyPorts => {
  const autoApprovalEngine: TAutoApprovalEngine = {
    validateConfig: ({ projectId, config, actor, policyType }) =>
      autoApprovalService.validateConfig({ projectId, config: config as TAutoApprovalConfig, actor, policyType }),
    toPolicyResponse: (config) => autoApprovalService.toPolicyResponse(config as TStoredAutoApproval | undefined),
    getInputDetails: (config) => autoApprovalService.getInputDetails(config as TStoredAutoApproval),
    parseInputValues: ({ stored, values, orgId, projectId }) =>
      autoApprovalService.parseInputValues({
        stored: stored as TStoredAutoApproval,
        values: values as TAutoApprovalInputValue[],
        orgId,
        projectId
      }),
    evaluate: async ({ stored, parsedInputs, isRecordUsed, orgId, projectId, requesterId, ctx }) =>
      (await autoApprovalService.evaluate({
        stored: stored as TStoredAutoApproval,
        parsedInputs: parsedInputs as TParsedAutoApprovalInput[],
        isRecordUsed,
        orgId,
        projectId,
        requesterId,
        ctx: ctx as TAutoApprovalContext
      })) as TAutoApprovalEvidence,
    getCatalog: (args) => autoApprovalService.getCatalog(args),
    listOptions: (args) => autoApprovalService.listOptions(args),
    toOutcome: (request, options) => toAutoApprovalOutcome(request, options),
    closestFailedRule: (evidence) => getClosestFailedRule(evidence as TLegacyAutoApprovalEvidence),
    claimedRecords
  };

  return {
    autoApprovalEngine,
    notifier: {
      notify: ({ type, ...args }) => dispatchApprovalNotification({ ...args, resource: type }, notificationDeps)
    },
    delegatedApproval,
    slackDecisions
  };
};
