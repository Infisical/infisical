import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  AUTO_APPROVAL_AI_CONSTRAINT,
  AUTO_APPROVAL_AI_SUBJECT,
  AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT,
  AUTO_APPROVAL_REQUESTER_SUBJECT,
  AutoApprovalConstraintValue,
  type TAutoApprovalCatalogConnection,
  type TAutoApprovalConfig,
  type TAutoApprovalConfigResponse
} from "@app/hooks/api/approvalPolicies";

export type TDraftCondition = {
  key: string;
  connectionId: string;
  subject: string;
  constraint: string;
  values: string[];
};

export type TDraftAiCondition = {
  key: string;
  prompt: string;
  contextConnectionIds: string[];
};

export type TBuiltInCondition = {
  key: string;
  subject: string;
  constraint: string;
  values: string[];
};

export type TDraftRule = {
  key: string;
  name: string;
  conditions: TDraftCondition[];
  aiConditions?: TDraftAiCondition[];
  builtInConditions?: TBuiltInCondition[];
};

export type TAutoApprovalDraft = {
  inputs: { connectionId: string; subject: string }[];
  rules: TDraftRule[];
};

export const AUTO_APPROVAL_LIMITS = {
  inputs: 10,
  rules: 20,
  conditions: 20,
  values: 50,
  valueLength: 255,
  aiPromptLength: 4000,
  aiContextConnections: 5
};

export const ASSIGNED_TO_REQUESTER_CONSTRAINT = "assigned-to-requester";
export const UNUSED_CONSTRAINT = "not-used-before";

export const newKey = () => crypto.randomUUID();

export const folderAutoApprovalScope = (folderId: string) => ({
  policyType: ApprovalPolicyType.PamAccess,
  scope: ApprovalPolicyScope.PamFolder,
  scopeId: folderId
});

export const toAutoApprovalDraft = (config?: TAutoApprovalConfigResponse): TAutoApprovalDraft => ({
  inputs: (config?.inputs ?? []).map(({ connectionId, subject }) => ({ connectionId, subject })),
  rules: (config?.rules ?? []).map((rule) => ({
    key: rule.id,
    name: rule.name,
    conditions: rule.conditions.flatMap((condition) =>
      condition.connectionId
        ? [
            {
              key: condition.id,
              connectionId: condition.connectionId,
              subject: condition.subject,
              constraint: condition.constraint,
              values: condition.values
            }
          ]
        : []
    ),
    aiConditions: rule.conditions
      .filter((condition) => condition.subject === AUTO_APPROVAL_AI_SUBJECT)
      .map(({ id, prompt, contextConnectionIds }) => ({
        key: id,
        prompt: prompt ?? "",
        contextConnectionIds
      })),
    builtInConditions: rule.conditions
      .filter(
        (condition) => !condition.connectionId && condition.subject !== AUTO_APPROVAL_AI_SUBJECT
      )
      .map(({ id, subject, constraint, values }) => ({ key: id, subject, constraint, values }))
  }))
});

export const toAutoApprovalConfig = (draft: TAutoApprovalDraft): TAutoApprovalConfig => ({
  inputs: draft.inputs,
  rules: draft.rules.map((rule) => ({
    name: rule.name.trim(),
    conditions: [
      ...rule.conditions.map(({ connectionId, subject, constraint, values }) => ({
        connectionId,
        subject,
        constraint,
        values
      })),
      ...(rule.aiConditions ?? []).map(({ prompt, contextConnectionIds }) => ({
        connectionId: null,
        subject: AUTO_APPROVAL_AI_SUBJECT,
        constraint: AUTO_APPROVAL_AI_CONSTRAINT,
        values: [],
        prompt: prompt.trim(),
        contextConnectionIds
      })),
      ...(rule.builtInConditions ?? []).map(({ subject, constraint, values }) => ({
        connectionId: null,
        subject,
        constraint,
        values
      }))
    ]
  }))
});

export const serializeAutoApprovalDraft = (draft: TAutoApprovalDraft) =>
  JSON.stringify(toAutoApprovalConfig(draft));

export const findSubject = (
  catalog: TAutoApprovalCatalogConnection[] | undefined,
  connectionId: string,
  subjectId: string
) => {
  const connection = catalog?.find((candidate) => candidate.id === connectionId);
  return {
    connection,
    subject: connection?.subjects.find((candidate) => candidate.id === subjectId)
  };
};

// Fields from two connections of the same app share a label, so the connection name tells them apart.
export const subjectDisplayLabel = (
  inputs: TAutoApprovalDraft["inputs"],
  catalog: TAutoApprovalCatalogConnection[] | undefined,
  connectionId: string,
  subjectId: string
) => {
  const { connection, subject } = findSubject(catalog, connectionId, subjectId);
  if (!subject) return null;
  const isShared = inputs.some(
    (input) =>
      (input.connectionId !== connectionId || input.subject !== subjectId) &&
      findSubject(catalog, input.connectionId, input.subject).subject?.label === subject.label
  );
  return isShared && connection ? `${subject.label} from ${connection.name}` : subject.label;
};

export const builtInConditionLabel = ({ subject, values }: TBuiltInCondition) => {
  if (subject === AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT)
    return "Requesting device passes the device posture policy";
  if (subject === AUTO_APPROVAL_REQUESTER_SUBJECT)
    return `Requester is one of ${values.length} allowed ${values.length === 1 ? "user or group" : "users or groups"}`;
  return subject;
};

export const isRequesterSubject = (subjectId: string) =>
  subjectId === AUTO_APPROVAL_REQUESTER_SUBJECT;

export const conditionError = (
  condition: TDraftCondition,
  catalog: TAutoApprovalCatalogConnection[] | undefined
): string | null => {
  if (!condition.connectionId || !condition.subject) return "Choose what to check";
  if (!condition.constraint) return "Choose a check";
  if (condition.values.length > AUTO_APPROVAL_LIMITS.values)
    return `Choose at most ${AUTO_APPROVAL_LIMITS.values} values`;
  if (condition.values.some((value) => value.length > AUTO_APPROVAL_LIMITS.valueLength))
    return `Values can be at most ${AUTO_APPROVAL_LIMITS.valueLength} characters`;
  const constraint = findSubject(
    catalog,
    condition.connectionId,
    condition.subject
  ).subject?.constraints.find((candidate) => candidate.id === condition.constraint);
  if (!constraint) return null;
  if (constraint.value === AutoApprovalConstraintValue.One && condition.values.length !== 1)
    return "Choose a value";
  if (constraint.value === AutoApprovalConstraintValue.Many && condition.values.length === 0)
    return "Choose at least one value";
  return null;
};

export const aiConditionError = (condition: TDraftAiCondition): string | null => {
  if (!condition.prompt.trim()) return "Describe when the AI should approve";
  if (condition.prompt.length > AUTO_APPROVAL_LIMITS.aiPromptLength)
    return `Instructions can be at most ${AUTO_APPROVAL_LIMITS.aiPromptLength} characters`;
  if (condition.contextConnectionIds.length > AUTO_APPROVAL_LIMITS.aiContextConnections)
    return `Choose at most ${AUTO_APPROVAL_LIMITS.aiContextConnections} connections`;
  return null;
};

export const ruleError = (rule: TDraftRule): string | null => {
  if (!rule.name.trim()) return "Name this rule";
  const count =
    rule.conditions.length +
    (rule.aiConditions?.length ?? 0) +
    (rule.builtInConditions?.length ?? 0);
  if (count === 0) return "Add at least one condition";
  if (count > AUTO_APPROVAL_LIMITS.conditions)
    return `A rule can have at most ${AUTO_APPROVAL_LIMITS.conditions} conditions`;
  return null;
};

// Some checks only mean something beside another check on the same record, like who set a status
// without which status
export const missingRequiredChecks = (
  rule: TDraftRule,
  catalog: TAutoApprovalCatalogConnection[] | undefined
) =>
  rule.conditions.flatMap((condition) => {
    if (!condition.subject || isRequesterSubject(condition.subject)) return [];
    const { subject } = findSubject(catalog, condition.connectionId, condition.subject);
    const constraint = subject?.constraints.find(({ id }) => id === condition.constraint);
    return (constraint?.requires ?? [])
      .filter(
        (required) =>
          !rule.conditions.some(
            (other) =>
              other.connectionId === condition.connectionId &&
              other.subject === condition.subject &&
              other.constraint === required.constraint
          )
      )
      .map((required) => ({ condition, required }));
  });

export const isRuleComplete = (
  rule: TDraftRule,
  catalog: TAutoApprovalCatalogConnection[] | undefined
) =>
  !ruleError(rule) &&
  !rule.conditions.some((condition) => conditionError(condition, catalog)) &&
  !rule.aiConditions?.some((condition) => aiConditionError(condition)) &&
  !rule.builtInConditions?.some(
    (condition) =>
      isRequesterSubject(condition.subject) &&
      (condition.values.length === 0 || condition.values.length > AUTO_APPROVAL_LIMITS.values)
  ) &&
  missingRequiredChecks(rule, catalog).length === 0;

export const subjectsMissingCheck = (
  rule: TDraftRule,
  catalog: TAutoApprovalCatalogConnection[] | undefined,
  constraintId: string
) => {
  const linked = new Map<string, TDraftCondition>();
  rule.conditions
    .filter((condition) => condition.subject && !isRequesterSubject(condition.subject))
    .forEach((condition) =>
      linked.set(`${condition.connectionId}:${condition.subject}`, condition)
    );
  return [...linked.values()].filter((condition) => {
    const { subject } = findSubject(catalog, condition.connectionId, condition.subject);
    return (
      subject?.constraints.some((constraint) => constraint.id === constraintId) &&
      !rule.conditions.some(
        (other) =>
          other.connectionId === condition.connectionId &&
          other.subject === condition.subject &&
          other.constraint === constraintId
      )
    );
  });
};

// A rule checks one connection per kind of record, so conditions on the same kind share a connection.
export const recordKind = (
  catalog: TAutoApprovalCatalogConnection[] | undefined,
  connectionId: string,
  subjectId: string
) => `${findSubject(catalog, connectionId, subjectId).connection?.app}:${subjectId}`;

export const defaultRuleConditions = (
  inputs: TAutoApprovalDraft["inputs"],
  catalog: TAutoApprovalCatalogConnection[] | undefined
): TDraftCondition[] => {
  const seenKinds = new Set<string>();
  return inputs.flatMap(({ connectionId, subject: subjectId }) => {
    const kind = recordKind(catalog, connectionId, subjectId);
    if (seenKinds.has(kind)) return [];
    seenKinds.add(kind);
    const { subject } = findSubject(catalog, connectionId, subjectId);
    return [UNUSED_CONSTRAINT, ASSIGNED_TO_REQUESTER_CONSTRAINT]
      .filter((constraintId) => subject?.constraints.some(({ id }) => id === constraintId))
      .map((constraint) => ({
        key: newKey(),
        connectionId,
        subject: subjectId,
        constraint,
        values: []
      }));
  });
};

export const inputRemovalBlocker = (
  rules: { name: string; conditions: { connectionId: string | null; subject: string }[] }[],
  connectionId: string,
  subject: string
) => {
  const names = rules
    .filter((rule) =>
      rule.conditions.some(
        (condition) => condition.connectionId === connectionId && condition.subject === subject
      )
    )
    .map((rule) => rule.name.trim() || "an unnamed rule");
  if (!names.length) return undefined;
  return `${new Intl.ListFormat("en").format(names)} ${names.length === 1 ? "checks" : "check"} this field. Remove those conditions first.`;
};
