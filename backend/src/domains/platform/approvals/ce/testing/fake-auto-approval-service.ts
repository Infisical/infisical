/* eslint-disable class-methods-use-this */
import { TAutoApprovalEvidence, TStoredAutoApproval } from "../models/auto-approval-types";
import { TAutoApprovalService, TAutoApprovalTransaction } from "../services/auto-approval/service";

type TEvaluateArgs = Parameters<TAutoApprovalService["evaluate"]>[0];

const evidenceFor = (stored: TStoredAutoApproval, passedIndex: number | null, reason: string | null) => ({
  version: 1 as const,
  evaluatedAt: new Date(0).toISOString(),
  approvedByRuleId: passedIndex === null ? null : (stored.rules[passedIndex]?.id ?? null),
  inputs: [],
  subjects: [],
  rules: stored.rules.map((rule, index) => ({
    id: rule.id,
    name: rule.name,
    passed: index === passedIndex,
    conditions:
      index === passedIndex
        ? []
        : rule.conditions.map((condition) => ({
            id: condition.id,
            connectionId: condition.connectionId,
            subject: condition.subject,
            constraint: condition.constraint,
            values: condition.values,
            description: "",
            passed: false,
            reason
          }))
  }))
});

export const failedEvidence = (stored: TStoredAutoApproval, reason = "Ticket is not approved"): TAutoApprovalEvidence =>
  evidenceFor(stored, null, reason);

export const approvingEvidence = (stored: TStoredAutoApproval): TAutoApprovalEvidence => evidenceFor(stored, 0, null);

// Stands in for the auto-approval engine: validateConfig passes the config through, and evaluate answers with
// `decide`, which fails every rule unless a test sets it. Stored rules are read from the real stores by the services.
export class FakeAutoApprovalService implements TAutoApprovalService {
  decide: (args: TEvaluateArgs) => Promise<TAutoApprovalEvidence> = async ({ stored }) => failedEvidence(stored);

  evaluations: TEvaluateArgs[] = [];

  validateConfig: TAutoApprovalService["validateConfig"] = async ({ config }) => config;

  findByPolicyIds: TAutoApprovalService["findByPolicyIds"] = async () => new Map();

  within(): TAutoApprovalTransaction {
    return { findByPolicyIds: async () => new Map(), replaceConfig: async () => {} };
  }

  toPolicyResponse: TAutoApprovalService["toPolicyResponse"] = (stored) => ({
    inputs: stored?.inputs ?? [],
    rules: stored?.rules ?? []
  });

  hasRuleWithoutInputs: TAutoApprovalService["hasRuleWithoutInputs"] = () => false;

  areInputsRequiredTogether: TAutoApprovalService["areInputsRequiredTogether"] = () => false;

  getInputDetails: TAutoApprovalService["getInputDetails"] = async () => [];

  parseInputValues: TAutoApprovalService["parseInputValues"] = async ({ values }) =>
    values.map((value) => ({ ...value, inputId: "", label: "", id: value.value, url: null }));

  evaluate: TAutoApprovalService["evaluate"] = async (args) => {
    this.evaluations.push(args);
    return this.decide(args);
  };

  getCatalog: TAutoApprovalService["getCatalog"] = async () => ({
    apps: [],
    fieldApps: [],
    requesterApps: [],
    ai: { model: null, contextApps: [], contextConnections: [] },
    connections: []
  });

  listOptions: TAutoApprovalService["listOptions"] = async () => ({ options: [] });
}
