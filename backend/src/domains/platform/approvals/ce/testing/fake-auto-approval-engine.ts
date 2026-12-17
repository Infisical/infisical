/* eslint-disable class-methods-use-this */
import { TAutoApprovalConfigRecord } from "../models/auto-approval-config";
import { TAutoApprovalConfigInput, TAutoApprovalEngine, TAutoApprovalEvidence } from "../services/dependencies";

type TEvaluateArgs = Parameters<TAutoApprovalEngine["evaluate"]>[0];

export const failedEvidence = (
  stored: TAutoApprovalConfigRecord,
  reason = "Ticket is not approved"
): TAutoApprovalEvidence => ({
  approvedByRuleId: null,
  inputs: [],
  rules: stored.rules.map((rule) => ({
    id: rule.id,
    name: rule.name,
    passed: false,
    conditions: rule.conditions.map((condition) => ({
      connectionId: condition.connectionId,
      subject: condition.subject,
      constraint: condition.constraint,
      reason
    }))
  }))
});

export const approvingEvidence = (stored: TAutoApprovalConfigRecord): TAutoApprovalEvidence => ({
  approvedByRuleId: stored.rules[0]?.id ?? null,
  inputs: [],
  rules: stored.rules.map((rule, index) => ({
    id: rule.id,
    name: rule.name,
    passed: index === 0,
    conditions: []
  }))
});

// Stands in for the legacy engine: validateConfig passes the config through, and evaluate answers with `decide`,
// which fails every rule unless a test sets it.
export class FakeAutoApprovalEngine implements TAutoApprovalEngine {
  decide: (args: TEvaluateArgs) => Promise<TAutoApprovalEvidence> = async ({ stored }) => failedEvidence(stored);

  evaluations: TEvaluateArgs[] = [];

  validateConfig: TAutoApprovalEngine["validateConfig"] = async ({ config }) => config as TAutoApprovalConfigInput;

  toPolicyResponse: TAutoApprovalEngine["toPolicyResponse"] = (config) => config ?? null;

  getInputDetails: TAutoApprovalEngine["getInputDetails"] = async () => [];

  parseInputValues: TAutoApprovalEngine["parseInputValues"] = async ({ values }) => values;

  evaluate: TAutoApprovalEngine["evaluate"] = async (args) => {
    this.evaluations.push(args);
    return this.decide(args);
  };

  getCatalog: TAutoApprovalEngine["getCatalog"] = async () => ({});

  listOptions: TAutoApprovalEngine["listOptions"] = async () => [];

  toOutcome: TAutoApprovalEngine["toOutcome"] = (request) =>
    request.autoApprovedAt ? { approvedAt: request.autoApprovedAt } : null;

  closestFailedRule: TAutoApprovalEngine["closestFailedRule"] = (evidence) => {
    const rule = evidence.rules.find((candidate) => !candidate.passed);
    if (!rule) return null;
    return { ruleName: rule.name, reason: rule.conditions.find((condition) => condition.reason)?.reason ?? null };
  };

  claimedRecords: TAutoApprovalEngine["claimedRecords"] = (evidence) => evidence.inputs;
}
