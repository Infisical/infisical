import { RuleViolationError } from "@app/domains/lib/errors";
import type { TAiJudgeResult } from "@app/domains/platform/ai/ce/module";
import { logger } from "@app/lib/logger";

import {
  AUTO_APPROVAL_AI_CONSTRAINT,
  AUTO_APPROVAL_AI_CONSTRAINT_LABEL,
  AUTO_APPROVAL_AI_SUBJECT,
  AUTO_APPROVAL_AI_SUBJECT_LABEL,
  AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT_LABEL,
  AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT,
  AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT_LABEL,
  AUTO_APPROVAL_REQUESTER_SUBJECT,
  AUTO_APPROVAL_UNUSED_CONSTRAINT,
  AUTO_APPROVAL_UNUSED_CONSTRAINT_LABEL,
  AutoApprovalConstraintValue,
  TAutoApprovalAvailability,
  TAutoApprovalConstraint,
  TAutoApprovalContext,
  TAutoApprovalEvidence,
  TAutoApprovalOutcome,
  TAutoApprovalPolicyResponse,
  TAutoApprovalSubject,
  TAutoApprovalTestResult,
  TDevicePostureJudge,
  TStoredAutoApproval
} from "./auto-approval-types";
import { ApprovalPolicyType } from "./enums";

export const getAutoApprovalSubjectKey = (condition: { inputId: string | null; connectionId: string | null }) =>
  condition.inputId ?? `${AUTO_APPROVAL_REQUESTER_SUBJECT}:${condition.connectionId}`;

export const isAiCondition = (condition: { subject: string }) => condition.subject === AUTO_APPROVAL_AI_SUBJECT;

export const getAvailableAutoApprovalConstraints = (
  availability: TAutoApprovalAvailability,
  app: string,
  subject: string
): string[] | undefined => {
  const subjects = Object.hasOwn(availability.providers, app)
    ? availability.providers[app as keyof TAutoApprovalAvailability["providers"]]
    : undefined;
  return subjects && Object.hasOwn(subjects, subject) ? subjects[subject] : undefined;
};

// Leaving the availability out allows every provider and condition in the registry
export const isAutoApprovalAppAvailable = (availability: TAutoApprovalAvailability | undefined, app: string) =>
  !availability || Object.hasOwn(availability.providers, app);

export const filterAvailableAutoApprovalApps = <T extends string>(
  apps: T[],
  availability: TAutoApprovalAvailability | undefined
) => apps.filter((app) => isAutoApprovalAppAvailable(availability, app));

export const isAutoApprovalConstraintAvailable = (
  availability: TAutoApprovalAvailability | undefined,
  app: string,
  subject: string,
  constraint: string
) => !availability || (getAvailableAutoApprovalConstraints(availability, app, subject) ?? []).includes(constraint);

export const isAutoApprovalAiAvailable = (availability: TAutoApprovalAvailability | undefined) =>
  !availability || availability.ai.includes(AUTO_APPROVAL_AI_CONSTRAINT);

export const isDevicePostureCondition = (condition: { subject: string }) =>
  condition.subject === AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT;

const evaluateDevicePostureCondition = (
  ctx: TAutoApprovalContext,
  judgeDevice: TDevicePostureJudge
): { passed: boolean; reason: string | null } => {
  if (!ctx.device) {
    return {
      passed: false,
      reason: "The request has no passed device check. Only accounts whose template requires device posture can pass"
    };
  }
  const result = judgeDevice(ctx.device.policy, ctx.device.facts);
  if (result.error) return { passed: false, reason: result.error };
  const failed = result.checks.find((check) => !check.passed);
  return failed
    ? { passed: false, reason: `${failed.provider} ${failed.label}: ${failed.detail}` }
    : { passed: true, reason: null };
};

export type TAiConditionResult = { passed: boolean; reason: string | null; ai: TAiJudgeResult | null };

export const AUTO_APPROVAL_MAX_OPTIONS = 100;

export const anyOf = (values: string[]) => values.join(" or ");

export const includesIgnoreCase = (values: string[], value: string | null) =>
  value !== null && values.some((candidate) => candidate.toLowerCase() === value.toLowerCase());

export const testValueIsOneOf = (actual: string | null, values: string[], noun: string): TAutoApprovalTestResult =>
  includesIgnoreCase(values, actual) ? { pass: true } : { pass: false, reason: `${noun} isn't ${anyOf(values)}` };

export const createOptionsErrorWrapper =
  (appName: string, getErrorMessage: (error: unknown) => string) =>
  async <T>(what: string, fetch: () => Promise<T>) => {
    try {
      return await fetch();
    } catch (error) {
      throw new RuleViolationError({ message: `Couldn't load ${what} from ${appName}: ${getErrorMessage(error)}` });
    }
  };

const formatTime = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;

const testCreatedRelativeToChange = (
  { appName, noun, id, createdAt: created }: { appName: string; noun: string; id: string; createdAt: string | null },
  ctx: TAutoApprovalContext,
  expected: "before" | "after"
): TAutoApprovalTestResult => {
  const createdAt = created ? new Date(created) : null;
  if (!createdAt || Number.isNaN(createdAt.getTime())) {
    return { pass: false, reason: `${appName} didn't say when ${id} was created` };
  }

  const changeRequestedAt = ctx.changeRequestedAt ? new Date(ctx.changeRequestedAt) : null;
  if (!changeRequestedAt || Number.isNaN(changeRequestedAt.getTime())) {
    return { pass: false, reason: "Couldn't tell when the secret change was requested" };
  }

  const difference = createdAt.getTime() - changeRequestedAt.getTime();
  if (expected === "after" ? difference > 0 : difference < 0) return { pass: true };

  let actual = "at the same time as";
  if (difference > 0) actual = "after";
  if (difference < 0) actual = "before";
  return {
    pass: false,
    reason: `${id} was created ${actual} the secret change (${noun} created ${formatTime(createdAt)}, change requested ${formatTime(changeRequestedAt)})`
  };
};

export const createCreatedRelativeToChangeConstraints = <TFacts>({
  appName,
  noun,
  getRecord
}: {
  appName: string;
  noun: string;
  getRecord: (facts: TFacts) => { id: string; createdAt: string | null };
}): Record<"after" | "before", TAutoApprovalConstraint<unknown, TFacts>> => {
  const build = (expected: "before" | "after"): TAutoApprovalConstraint<unknown, TFacts> => ({
    label: `was created ${expected} the secret change`,
    value: AutoApprovalConstraintValue.None,
    policyTypes: [ApprovalPolicyType.SecretChange],
    test: (facts, _values, ctx) => testCreatedRelativeToChange({ appName, noun, ...getRecord(facts) }, ctx, expected)
  });
  return { after: build("after"), before: build("before") };
};

export const describeAutoApprovalCondition = (subjectLabel: string, constraintLabel: string, values: string[]) =>
  [subjectLabel, constraintLabel, values.join(" or ")].filter(Boolean).join(" ");

const describeValues = (
  constraint: { describeValues?: (facts: unknown, values: string[]) => string[] } | undefined,
  facts: unknown,
  values: string[]
) => {
  if (!constraint?.describeValues || !facts) return values;
  try {
    return constraint.describeValues(facts, values);
  } catch {
    return values;
  }
};

export type TResolvedAutoApprovalSubject = {
  label: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  definition: Pick<TAutoApprovalSubject<any, any>, "input" | "constraints"> | null;
  facts: unknown;
  error: string | null;
  recordId?: string | null;
  stableId?: string | null;
  previouslyUsed?: boolean;
};

// Every condition in a rule must pass and the first passing rule approves
export const evaluateAutoApprovalRules = (
  rules: TStoredAutoApproval["rules"],
  subjects: Map<string, TResolvedAutoApprovalSubject>,
  ctx: TAutoApprovalContext,
  judgeDevice: TDevicePostureJudge,
  aiResults: Map<string, TAiConditionResult> = new Map()
): Pick<TAutoApprovalEvidence, "rules" | "approvedByRuleId"> => {
  const evaluated = rules.map((rule) => {
    const conditions = rule.conditions.map((condition) => {
      if (isAiCondition(condition)) {
        const result = aiResults.get(condition.id);
        return {
          id: condition.id,
          connectionId: null,
          subject: condition.subject,
          constraint: condition.constraint,
          values: condition.values,
          description: describeAutoApprovalCondition(
            AUTO_APPROVAL_AI_SUBJECT_LABEL,
            AUTO_APPROVAL_AI_CONSTRAINT_LABEL,
            []
          ),
          passed: result?.passed ?? false,
          reason: result ? result.reason : "The AI didn't review this request",
          ai: result?.ai ?? null
        };
      }

      if (isDevicePostureCondition(condition)) {
        return {
          id: condition.id,
          connectionId: null,
          subject: condition.subject,
          constraint: condition.constraint,
          values: [],
          description: describeAutoApprovalCondition(
            AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT_LABEL,
            AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT_LABEL,
            []
          ),
          ...evaluateDevicePostureCondition(ctx, judgeDevice)
        };
      }

      const subject = subjects.get(getAutoApprovalSubjectKey(condition));
      const isUnusedCheck =
        condition.constraint === AUTO_APPROVAL_UNUSED_CONSTRAINT && Boolean(subject?.definition?.input);
      const constraint = isUnusedCheck ? undefined : subject?.definition?.constraints[condition.constraint];
      const base = {
        id: condition.id,
        connectionId: condition.connectionId ?? null,
        subject: condition.subject,
        constraint: condition.constraint,
        values: condition.values,
        description: describeAutoApprovalCondition(
          subject?.label ?? condition.subject,
          isUnusedCheck ? AUTO_APPROVAL_UNUSED_CONSTRAINT_LABEL : (constraint?.label ?? condition.constraint),
          describeValues(constraint, subject?.facts, condition.values)
        )
      };

      if (!subject || (!constraint && !isUnusedCheck)) {
        return { ...base, passed: false, reason: "This check is no longer available" };
      }
      if (subject.error) return { ...base, passed: false, reason: subject.error };
      if (!constraint) {
        return subject.previouslyUsed
          ? {
              ...base,
              passed: false,
              reason: `${subject.label} ${subject.recordId} was already used for another request`
            }
          : { ...base, passed: true, reason: null };
      }

      try {
        const result = constraint.test(subject.facts, condition.values, ctx);
        return { ...base, passed: result.pass, reason: result.pass ? null : (result.reason ?? "Condition not met") };
      } catch (error) {
        logger.error(error, `Auto-approval condition test failed [conditionId=${condition.id}]`);
        return { ...base, passed: false, reason: "Couldn't evaluate this condition" };
      }
    });

    return {
      id: rule.id,
      name: rule.name,
      passed: conditions.length > 0 && conditions.every((condition) => condition.passed),
      conditions
    };
  });

  return { rules: evaluated, approvedByRuleId: evaluated.find((rule) => rule.passed)?.id ?? null };
};

const isAutoApprovalEvidence = (value: unknown): value is TAutoApprovalEvidence =>
  Boolean(value) &&
  typeof value === "object" &&
  (value as { version?: unknown }).version === 1 &&
  Array.isArray((value as { rules?: unknown }).rules);

// The requester isn't told why the AI declined, so they can't tune their input against it
const getVisibleReason = (condition: { subject: string; passed: boolean; reason: string | null }, hideAi: boolean) =>
  hideAi && isAiCondition(condition) && !condition.passed ? null : condition.reason;

// What the API returns about an evaluation: results and reasons
export const toAutoApprovalOutcome = (
  request: {
    autoApprovedAt?: Date | null;
    autoApprovalEvidence?: unknown;
  },
  { hideAi = false }: { hideAi?: boolean } = {}
): TAutoApprovalOutcome | null => {
  const evidence = request.autoApprovalEvidence;
  if (!isAutoApprovalEvidence(evidence)) return null;

  return {
    approvedAt: request.autoApprovedAt ?? null,
    approvedByRuleId: evidence.approvedByRuleId,
    inputs: (evidence.inputs ?? []).map(({ label, id, url }) => ({ label, value: id, url })),
    rules: evidence.rules.map((rule) => ({
      id: rule.id,
      name: rule.name,
      passed: rule.passed,
      conditions: rule.conditions.map(({ id, subject, description, passed, reason, ai }) => ({
        id,
        description,
        passed,
        reason: getVisibleReason({ subject, passed, reason }, hideAi),
        ai:
          ai && !hideAi
            ? {
                model: ai.model,
                approve: ai.approve,
                reason: ai.reason,
                error: ai.error,
                toolCalls: ai.toolCalls.map(({ tool, connectionName, input, summary, error }) => ({
                  tool,
                  connectionName,
                  input,
                  summary,
                  error
                }))
              }
            : null
      }))
    }))
  };
};

// The approving rule and what it checked, for audit logs and notifications
export const getAutoApprovalSummary = (evidence: unknown) => {
  if (!isAutoApprovalEvidence(evidence)) return null;

  const rule = evidence.rules.find((candidate) => candidate.id === evidence.approvedByRuleId);
  return {
    ruleId: evidence.approvedByRuleId,
    ruleName: rule?.name,
    linkedRecords: (evidence.inputs ?? []).map(({ label, id }) => ({ label, value: id })),
    conditions: (rule?.conditions ?? []).map((condition) => condition.description)
  };
};

// The rule that came closest to passing best explains a refusal: fewest failed conditions, then most passed
export const getClosestFailedRule = (evidence: Pick<TAutoApprovalEvidence, "rules">) => {
  const [closest] = evidence.rules
    .filter((rule) => !rule.passed)
    .map((rule) => ({
      rule,
      failed: rule.conditions.filter((condition) => !condition.passed).length,
      passed: rule.conditions.filter((condition) => condition.passed).length
    }))
    .sort((a, b) => a.failed - b.failed || b.passed - a.passed);
  if (!closest) return null;

  // AI checks never explain a refusal, so a rule that failed only on one gives no reason
  const failedCondition = closest.rule.conditions.find((condition) => !condition.passed && !isAiCondition(condition));
  return {
    ruleName: closest.rule.name,
    reason: failedCondition ? (failedCondition.reason ?? failedCondition.description) : null
  };
};

// The inputs an approval by this evidence claims: those a not-used-before condition of the approving rule checked.
export const getClaimedAutoApprovalRecords = (
  evidence: Pick<TAutoApprovalEvidence, "rules" | "inputs" | "approvedByRuleId">
) => {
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

export const toAutoApprovalPolicyResponse = (stored?: TStoredAutoApproval): TAutoApprovalPolicyResponse => ({
  inputs: (stored?.inputs ?? []).map(({ id, connectionId, subject }) => ({ id, connectionId, subject })),
  rules: (stored?.rules ?? []).map((rule) => ({
    id: rule.id,
    name: rule.name,
    conditions: rule.conditions.map(
      ({ id, connectionId, subject, constraint, values, prompt, contextConnectionIds }) => ({
        id,
        connectionId,
        subject,
        constraint,
        values,
        prompt,
        contextConnectionIds
      })
    )
  }))
});

export const hasAutoApprovalRuleWithoutInputs = (stored?: TStoredAutoApproval): boolean =>
  Boolean(
    stored?.rules.some((rule) => rule.conditions.length > 0 && rule.conditions.every((condition) => !condition.inputId))
  );

// True when a requester has to fill in every request form field, because each rule that reads one reads all of them
export const areAutoApprovalInputsRequiredTogether = (stored?: TStoredAutoApproval): boolean => {
  if (!stored?.inputs.length) return false;
  const inputRules = stored.rules
    .map((rule) => new Set(rule.conditions.flatMap((condition) => (condition.inputId ? [condition.inputId] : []))))
    .filter((inputIds) => inputIds.size > 0);
  return (
    inputRules.length > 0 && inputRules.every((inputIds) => stored.inputs.every((input) => inputIds.has(input.id)))
  );
};
