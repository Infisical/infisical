import {
  areAutoApprovalInputsRequiredTogether,
  createCreatedRelativeToChangeConstraints,
  evaluateAutoApprovalRules,
  filterAvailableAutoApprovalApps,
  getAutoApprovalSummary,
  getAvailableAutoApprovalConstraints,
  getClaimedAutoApprovalRecords,
  getClosestFailedRule,
  hasAutoApprovalRuleWithoutInputs,
  isAutoApprovalAiAvailable,
  isAutoApprovalConstraintAvailable,
  toAutoApprovalOutcome,
  TResolvedAutoApprovalSubject
} from "./auto-approval-rules";
import {
  AUTO_APPROVAL_AI_CONSTRAINT,
  AUTO_APPROVAL_AI_SUBJECT,
  AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT,
  AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT,
  AUTO_APPROVAL_REQUESTER_SUBJECT,
  AUTO_APPROVAL_UNUSED_CONSTRAINT,
  AutoApprovalConstraintValue,
  SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY,
  TAutoApprovalContext,
  TAutoApprovalSubject,
  TDevicePostureJudge,
  TStoredAutoApproval
} from "./auto-approval-types";
import { ApprovalPolicyType } from "./enums";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

type TFacts = { status: string };

const judge: TDevicePostureJudge = () => ({ checks: [], error: null });

const ticket: TAutoApprovalSubject<unknown, TFacts> = {
  label: "Jira ticket",
  input: { label: "Jira ticket", placeholder: "PAY-123", parse: (value) => value },
  resolve: async () => ({ status: "Approved" }),
  constraints: {
    status: {
      label: "has status",
      value: AutoApprovalConstraintValue.Many,
      test: (facts, values) =>
        values.includes(facts.status) ? { pass: true } : { pass: false, reason: `status is ${facts.status}` }
    },
    broken: {
      label: "is broken",
      value: AutoApprovalConstraintValue.None,
      test: () => {
        throw new Error("boom");
      }
    },
    named: {
      label: "is named",
      value: AutoApprovalConstraintValue.Many,
      describeValues: (_facts, values) => values.map((value) => value.toUpperCase()),
      test: () => ({ pass: true })
    }
  }
};

const ctx: TAutoApprovalContext = { requester: { email: "dev@acme.com" } };

const condition = (id: string, constraint: string, values: string[], inputId: string | null = "input-1") => ({
  id,
  inputId,
  connectionId: "connection-1",
  subject: inputId ? "submitted-ticket" : AUTO_APPROVAL_REQUESTER_SUBJECT,
  constraint,
  values,
  prompt: null,
  contextConnectionIds: []
});

const resolved = (status: string, error: string | null = null) =>
  new Map<string, TResolvedAutoApprovalSubject>([
    ["input-1", { label: "Jira ticket", definition: ticket, facts: { status }, error }]
  ]);

describe("evaluateAutoApprovalRules", () => {
  const rules: TStoredAutoApproval["rules"] = [
    { id: "rule-1", name: "Scheduled change", conditions: [condition("c-1", "status", ["Scheduled"])] },
    { id: "rule-2", name: "Approved ticket", conditions: [condition("c-2", "status", ["Approved"])] }
  ];

  test("approves with the first rule whose conditions all pass", () => {
    const result = evaluateAutoApprovalRules(rules, resolved("Approved"), ctx, judge);

    expect(result.approvedByRuleId).toBe("rule-2");
    expect(result.rules.map((rule) => rule.passed)).toEqual([false, true]);
    expect(result.rules[0].conditions[0]).toMatchObject({
      description: "Jira ticket has status Scheduled",
      passed: false,
      reason: "status is Approved"
    });
  });

  test("requires every condition in a rule", () => {
    const result = evaluateAutoApprovalRules(
      [
        {
          id: "rule-1",
          name: "Both",
          conditions: [condition("c-1", "status", ["Approved"]), condition("c-2", "status", ["Done"])]
        }
      ],
      resolved("Approved"),
      ctx,
      judge
    );

    expect(result.approvedByRuleId).toBeNull();
  });

  test("fails closed when the subject could not be fetched, the check is gone, or the test throws", () => {
    expect(evaluateAutoApprovalRules(rules, resolved("Approved", "Couldn't reach Jira"), ctx, judge)).toMatchObject({
      approvedByRuleId: null,
      rules: [{ conditions: [{ reason: "Couldn't reach Jira" }] }, { conditions: [{ reason: "Couldn't reach Jira" }] }]
    });

    const missing = evaluateAutoApprovalRules(
      [{ id: "rule-1", name: "Gone", conditions: [condition("c-1", "removed", [])] }],
      resolved("Approved"),
      ctx,
      judge
    );
    expect(missing.rules[0].conditions[0]).toMatchObject({
      passed: false,
      reason: "This check is no longer available"
    });

    const throwing = evaluateAutoApprovalRules(
      [{ id: "rule-1", name: "Broken", conditions: [condition("c-1", "broken", [])] }],
      resolved("Approved"),
      ctx,
      judge
    );
    expect(throwing.approvedByRuleId).toBeNull();
  });

  test("describes values the way the provider names them", () => {
    const result = evaluateAutoApprovalRules(
      [{ id: "rule-1", name: "Named", conditions: [condition("c-1", "named", ["a", "b"])] }],
      resolved("Approved"),
      ctx,
      judge
    );
    expect(result.rules[0].conditions[0]).toMatchObject({
      description: "Jira ticket is named A or B",
      values: ["a", "b"]
    });
  });

  test("never approves with a rule that has no conditions", () => {
    expect(
      evaluateAutoApprovalRules([{ id: "rule-1", name: "Empty", conditions: [] }], resolved("Approved"), ctx, judge)
    ).toMatchObject({ approvedByRuleId: null });
  });

  test("passes the reuse check only for a record no earlier approved request linked", () => {
    const unusedRules = [
      { id: "rule-1", name: "Single use", conditions: [condition("c-1", AUTO_APPROVAL_UNUSED_CONSTRAINT, [])] }
    ];
    const subjects = (previouslyUsed: boolean) =>
      new Map<string, TResolvedAutoApprovalSubject>([
        [
          "input-1",
          { label: "Jira ticket", definition: ticket, facts: {}, error: null, recordId: "PAY-123", previouslyUsed }
        ]
      ]);

    expect(evaluateAutoApprovalRules(unusedRules, subjects(false), ctx, judge).approvedByRuleId).toBe("rule-1");
    expect(evaluateAutoApprovalRules(unusedRules, subjects(true), ctx, judge).rules[0].conditions[0]).toMatchObject({
      description: "Jira ticket hasn't been used before",
      passed: false,
      reason: "Jira ticket PAY-123 was already used for another request"
    });
  });
});

describe("toAutoApprovalOutcome", () => {
  const evidence = {
    version: 1,
    evaluatedAt: "2026-10-13T00:00:00.000Z",
    approvedByRuleId: "rule-1",
    inputs: [
      {
        inputId: "input-1",
        connectionId: "connection-1",
        subject: "submitted-ticket",
        label: "Jira ticket",
        value: "https://acme.atlassian.net/browse/PAY-123",
        id: "PAY-123",
        url: "https://acme.atlassian.net/browse/PAY-123",
        stableId: "10001"
      }
    ],
    subjects: [
      {
        connectionId: "connection-1",
        subject: "submitted-ticket",
        inputId: "input-1",
        facts: { secret: 1 },
        error: null
      }
    ],
    rules: [
      {
        id: "rule-1",
        name: "Approved ticket",
        passed: true,
        conditions: [
          {
            id: "c-1",
            connectionId: "connection-1",
            subject: "submitted-ticket",
            constraint: "status",
            values: ["Approved"],
            description: "Jira ticket has status Approved",
            passed: true,
            reason: null
          }
        ]
      }
    ]
  };

  test("returns results and reasons without the fetched facts", () => {
    const approvedAt = new Date();
    const outcome = toAutoApprovalOutcome({ autoApprovedAt: approvedAt, autoApprovalEvidence: evidence });

    expect(outcome).toEqual({
      approvedAt,
      approvedByRuleId: "rule-1",
      inputs: [{ label: "Jira ticket", value: "PAY-123", url: "https://acme.atlassian.net/browse/PAY-123" }],
      rules: [
        {
          id: "rule-1",
          name: "Approved ticket",
          passed: true,
          conditions: [
            { id: "c-1", description: "Jira ticket has status Approved", passed: true, reason: null, ai: null }
          ]
        }
      ]
    });
    expect(JSON.stringify(outcome)).not.toContain("secret");
  });

  test("is null for a request that was never evaluated", () => {
    expect(toAutoApprovalOutcome({ autoApprovalEvidence: null })).toBeNull();
    expect(toAutoApprovalOutcome({})).toBeNull();
  });

  test("summarizes the approving rule for audit logs", () => {
    expect(getAutoApprovalSummary(evidence)).toEqual({
      ruleId: "rule-1",
      ruleName: "Approved ticket",
      linkedRecords: [{ label: "Jira ticket", value: "PAY-123" }],
      conditions: ["Jira ticket has status Approved"]
    });
  });
});

describe("getClosestFailedRule", () => {
  const result = (passed: boolean, reason: string | null = null) => ({
    id: "c",
    connectionId: "conn",
    subject: "submitted-ticket",
    constraint: "status",
    values: [],
    description: "Jira ticket has status Approved",
    passed,
    reason
  });

  test("picks the failed rule with the fewest failed conditions, then the most passed", () => {
    expect(
      getClosestFailedRule({
        rules: [
          { id: "a", name: "Two misses", passed: false, conditions: [result(false, "a1"), result(false, "a2")] },
          { id: "b", name: "One miss", passed: false, conditions: [result(false, "b1")] },
          {
            id: "c",
            name: "One miss, more passes",
            passed: false,
            conditions: [result(true), result(false, "c1")]
          }
        ]
      })
    ).toEqual({ ruleName: "One miss, more passes", reason: "c1" });
  });

  test("is null when no rule failed", () => {
    expect(getClosestFailedRule({ rules: [] })).toBeNull();
  });
});

describe("AI conditions", () => {
  const aiCondition = {
    id: "c-ai",
    inputId: null,
    connectionId: null,
    subject: AUTO_APPROVAL_AI_SUBJECT,
    constraint: AUTO_APPROVAL_AI_CONSTRAINT,
    values: [],
    prompt: "Approve if the reason cites an open incident",
    contextConnectionIds: ["jira-1"]
  };
  const rules: TStoredAutoApproval["rules"] = [
    { id: "rule-1", name: "Incident access", conditions: [condition("c-1", "status", ["Scheduled"]), aiCondition] }
  ];
  const aiResult = {
    approve: true,
    reason: "INC-1 is open and assigned to the requester",
    model: "claude-test",
    error: null,
    toolCalls: [
      {
        tool: "jira_get_ticket",
        connectionId: "jira-1",
        connectionName: "jira-cloud",
        input: { key: "INC-1" },
        summary: "Read INC-1 (Open, assigned to Dev)",
        error: null,
        result: { key: "INC-1", description: "secret details" }
      }
    ]
  };

  test("fails an AI condition the AI didn't review", () => {
    const result = evaluateAutoApprovalRules(rules, resolved("Scheduled"), ctx, judge);
    expect(result.approvedByRuleId).toBeNull();
    expect(result.rules[0].conditions[1]).toMatchObject({
      passed: false,
      reason: "The AI didn't review this request",
      description: "AI approves the request"
    });
  });

  test("approves when the AI approves and the other conditions pass", () => {
    const result = evaluateAutoApprovalRules(
      rules,
      resolved("Scheduled"),
      ctx,
      judge,
      new Map([["c-ai", { passed: true, reason: null, ai: aiResult }]])
    );
    expect(result.approvedByRuleId).toBe("rule-1");
    expect(result.rules[0].conditions[1].ai).toEqual(aiResult);
  });

  test("returns the AI's steps without what the tools returned", () => {
    const evidence = {
      version: 1,
      evaluatedAt: new Date().toISOString(),
      inputs: [],
      subjects: [],
      ...evaluateAutoApprovalRules(
        rules,
        resolved("Scheduled"),
        ctx,
        judge,
        new Map([["c-ai", { passed: true, reason: null, ai: aiResult }]])
      )
    };
    const outcome = toAutoApprovalOutcome({ autoApprovedAt: new Date(), autoApprovalEvidence: evidence });
    const ai = outcome?.rules[0].conditions[1].ai;
    expect(ai?.reason).toBe(aiResult.reason);
    expect(ai?.toolCalls).toEqual([
      {
        tool: "jira_get_ticket",
        connectionName: "jira-cloud",
        input: { key: "INC-1" },
        summary: "Read INC-1 (Open, assigned to Dev)",
        error: null
      }
    ]);
    expect(JSON.stringify(outcome)).not.toContain("secret details");
    expect(outcome?.rules[0].conditions[0].ai).toBeNull();
  });

  test("hides the AI's reasoning and lookups from the requester", () => {
    const declined = { ...aiResult, approve: false, reason: "INC-1 is closed" };
    const evidence = {
      version: 1,
      evaluatedAt: new Date().toISOString(),
      inputs: [],
      subjects: [],
      ...evaluateAutoApprovalRules(
        rules,
        resolved("Scheduled"),
        ctx,
        judge,
        new Map([["c-ai", { passed: false, reason: "INC-1 is closed", ai: declined }]])
      )
    };

    const outcome = toAutoApprovalOutcome({ autoApprovalEvidence: evidence }, { hideAi: true });

    expect(outcome?.rules[0].conditions[1]).toMatchObject({ reason: null, ai: null });
    expect(JSON.stringify(outcome)).not.toContain("INC-1 is closed");
    expect(getClosestFailedRule(evidence)?.reason).toBeNull();
    expect(toAutoApprovalOutcome({ autoApprovalEvidence: evidence })?.rules[0].conditions[1].reason).toBe(
      "INC-1 is closed"
    );
  });
});

describe("getAvailableAutoApprovalConstraints", () => {
  test("lists the constraints allowed on a service's subject", () => {
    expect(
      getAvailableAutoApprovalConstraints(SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY, "incident-io", "requester")
    ).toEqual(["on-call"]);
  });

  test("returns nothing for a service or subject that isn't listed, including inherited object keys", () => {
    expect(
      getAvailableAutoApprovalConstraints(SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY, "github", "requester")
    ).toBeUndefined();
    expect(
      getAvailableAutoApprovalConstraints(SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY, "jira", "requester")
    ).toBeUndefined();
    expect(
      getAvailableAutoApprovalConstraints(SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY, "constructor", "requester")
    ).toBeUndefined();
    expect(
      getAvailableAutoApprovalConstraints(SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY, "jira", "constructor")
    ).toBeUndefined();
  });
});

describe("auto-approval availability checks", () => {
  test("allow everything when no availability is given", () => {
    expect(filterAvailableAutoApprovalApps(["jira", "github"], undefined)).toEqual(["jira", "github"]);
    expect(isAutoApprovalConstraintAvailable(undefined, "github", "requester", "anything")).toBe(true);
    expect(isAutoApprovalAiAvailable(undefined)).toBe(true);
  });

  test("keep only the apps, checks and AI the availability lists", () => {
    const availability = SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY;

    expect(filterAvailableAutoApprovalApps(["jira", "github", "incident-io", "linear"], availability)).toEqual([
      "jira",
      "incident-io",
      "linear"
    ]);
    expect(isAutoApprovalConstraintAvailable(availability, "incident-io", "requester", "on-call")).toBe(true);
    expect(isAutoApprovalConstraintAvailable(availability, "linear", "submitted-issue", "status-set-by")).toBe(true);
    expect(isAutoApprovalConstraintAvailable(availability, "linear", "submitted-issue", "approved")).toBe(false);
    expect(isAutoApprovalConstraintAvailable(availability, "jira", "requester", "on-call")).toBe(false);
    expect(isAutoApprovalAiAvailable(availability)).toBe(true);
    expect(isAutoApprovalAiAvailable({ ...availability, ai: [] })).toBe(false);
  });
});

describe("createCreatedRelativeToChangeConstraints", () => {
  const { after, before } = createCreatedRelativeToChangeConstraints<{ ref: string; createdAt: string | null }>({
    appName: "Tracker",
    noun: "item",
    getRecord: ({ ref, createdAt }) => ({ id: ref, createdAt })
  });
  const changeCtx: TAutoApprovalContext = {
    requester: { email: "dev@acme.com" },
    changeRequestedAt: new Date("2026-01-01T10:00:00.000Z")
  };
  const item = (createdAt: string | null) => ({ ref: "OPS-1", createdAt });

  test("created after the change passes only for a record created later", () => {
    expect(after.test(item("2026-01-01T10:30:00.000+0000"), [], changeCtx)).toEqual({ pass: true });
    expect(after.test(item("2026-01-01T09:00:00.000+0000"), [], changeCtx)).toEqual({
      pass: false,
      reason:
        "OPS-1 was created before the secret change (item created 2026-01-01 09:00 UTC, change requested 2026-01-01 10:00 UTC)"
    });
  });

  test("created before the change passes only for a record created earlier", () => {
    expect(before.test(item("2026-01-01T11:00:00.000+0100"), [], changeCtx).pass).toBe(false);
    expect(before.test(item("2026-01-01T10:30:00.000+0100"), [], changeCtx)).toEqual({ pass: true });
    expect(before.test(item("2026-01-01T12:00:00.000+0000"), [], changeCtx).reason).toBe(
      "OPS-1 was created after the secret change (item created 2026-01-01 12:00 UTC, change requested 2026-01-01 10:00 UTC)"
    );
  });

  test("a record created at the same moment as the change passes neither check", () => {
    const sameTime = item("2026-01-01T10:00:00.000+0000");
    expect(after.test(sameTime, [], changeCtx).pass).toBe(false);
    expect(before.test(sameTime, [], changeCtx).reason).toBe(
      "OPS-1 was created at the same time as the secret change (item created 2026-01-01 10:00 UTC, change requested 2026-01-01 10:00 UTC)"
    );
  });

  test("fails closed when either time is missing or unreadable", () => {
    [after, before].forEach((constraint) => {
      expect(constraint.test(item(null), [], changeCtx)).toEqual({
        pass: false,
        reason: "Tracker didn't say when OPS-1 was created"
      });
      expect(constraint.test(item("not a date"), [], changeCtx).reason).toBe(
        "Tracker didn't say when OPS-1 was created"
      );
      expect(constraint.test(item("2026-01-01T09:00:00.000+0000"), [], { requester: { email: null } })).toEqual({
        pass: false,
        reason: "Couldn't tell when the secret change was requested"
      });
    });
  });

  test("are offered only to secret change policies", () => {
    expect(after.policyTypes).toEqual([ApprovalPolicyType.SecretChange]);
    expect(before.policyTypes).toEqual([ApprovalPolicyType.SecretChange]);
    expect(after.label).toBe("was created after the secret change");
    expect(before.label).toBe("was created before the secret change");
  });
});

describe("device posture conditions", () => {
  const rules: TStoredAutoApproval["rules"] = [
    {
      id: "rule-1",
      name: "Compliant device",
      conditions: [
        {
          id: "c-1",
          inputId: null,
          connectionId: null,
          subject: AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT,
          constraint: AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT,
          values: [],
          prompt: null,
          contextConnectionIds: []
        }
      ]
    }
  ];
  const device: TAutoApprovalContext["device"] = {
    verificationId: "ver-1",
    serialNumber: "C02X",
    policy: { name: "template policy" },
    facts: { name: "device facts" }
  };
  const judgeWith =
    (result: ReturnType<TDevicePostureJudge>): TDevicePostureJudge =>
    (policy, facts) => {
      expect(policy).toBe(device?.policy);
      expect(facts).toBe(device?.facts);
      return result;
    };

  test("judges the device by the policy the resource supplies", () => {
    const passing = judgeWith({
      checks: [{ provider: "SentinelOne", label: "Disk Encrypted", passed: true, detail: "Encrypted" }],
      error: null
    });
    expect(evaluateAutoApprovalRules(rules, new Map(), { ...ctx, device }, passing).approvedByRuleId).toBe("rule-1");

    const failing = judgeWith({
      checks: [
        { provider: "SentinelOne", label: "Disk Encrypted", passed: true, detail: "Encrypted" },
        { provider: "SentinelOne", label: "Minimum OS Version", passed: false, detail: "14.6 is below 15.0" }
      ],
      error: null
    });
    const [failed] = evaluateAutoApprovalRules(rules, new Map(), { ...ctx, device }, failing).rules[0].conditions;
    expect(failed.passed).toBe(false);
    expect(failed.reason).toBe("SentinelOne Minimum OS Version: 14.6 is below 15.0");
  });

  test("fails with the judge's error", () => {
    const erroring = judgeWith({ checks: [], error: "The device isn't enrolled in SentinelOne" });
    const [failed] = evaluateAutoApprovalRules(rules, new Map(), { ...ctx, device }, erroring).rules[0].conditions;
    expect(failed).toMatchObject({ passed: false, reason: "The device isn't enrolled in SentinelOne" });
  });

  test("fails without a device check, as for an account whose template doesn't require device posture", () => {
    const [failed] = evaluateAutoApprovalRules(rules, new Map(), ctx, judge).rules[0].conditions;
    expect(failed.passed).toBe(false);
    expect(failed.reason).toContain("template requires device posture");
  });
});

describe("getClaimedAutoApprovalRecords", () => {
  const input = (subject: string) => ({
    inputId: `input-${subject}`,
    connectionId: "jira-connection",
    subject,
    label: "Jira ticket",
    value: "PAY-1",
    id: "PAY-1",
    url: null,
    stableId: "10001"
  });
  const checked = (subject: string, constraint: string) => ({
    id: `c-${subject}-${constraint}`,
    connectionId: "jira-connection",
    subject,
    constraint,
    values: [],
    description: "",
    passed: true,
    reason: null
  });

  test("claims only the inputs a not-used-before condition of the approving rule checked", () => {
    const evidence = {
      version: 1 as const,
      evaluatedAt: new Date().toISOString(),
      approvedByRuleId: "rule-2",
      inputs: [input("ticket"), input("other")],
      subjects: [],
      rules: [
        {
          id: "rule-1",
          name: "Unused other",
          passed: false,
          conditions: [checked("other", AUTO_APPROVAL_UNUSED_CONSTRAINT)]
        },
        {
          id: "rule-2",
          name: "Unused ticket",
          passed: true,
          conditions: [checked("ticket", AUTO_APPROVAL_UNUSED_CONSTRAINT), checked("other", "status")]
        }
      ]
    };
    expect(getClaimedAutoApprovalRecords(evidence)).toEqual([input("ticket")]);
    expect(getClaimedAutoApprovalRecords({ ...evidence, approvedByRuleId: null })).toEqual([]);
  });
});

type TStoredCondition = TStoredAutoApproval["rules"][number]["conditions"][number];

const statusCondition = (id: string, status: string): TStoredCondition => ({
  id,
  inputId: null,
  connectionId: "connection-1",
  subject: AUTO_APPROVAL_REQUESTER_SUBJECT,
  constraint: "status",
  values: [status],
  prompt: null,
  contextConnectionIds: []
});

describe("hasAutoApprovalRuleWithoutInputs", () => {
  const ticketCondition: TStoredCondition = { ...statusCondition("ticket", "Approved"), inputId: "input-1" };
  const rule = (conditions: TStoredCondition[]) => ({ id: "rule-1", name: "Rule", conditions });
  const stored = (rules: TStoredAutoApproval["rules"]): TStoredAutoApproval => ({
    inputs: [{ id: "input-1", connectionId: "connection-1", subject: "submitted-ticket" }],
    rules
  });

  test("is true when one rule reads no request form field", () => {
    expect(
      hasAutoApprovalRuleWithoutInputs(
        stored([rule([ticketCondition]), rule([statusCondition("on-call", "Approved")])])
      )
    ).toBe(true);
  });

  test("is false when every rule reads a request form field, has no conditions, or the policy has no rules", () => {
    expect(hasAutoApprovalRuleWithoutInputs(stored([rule([ticketCondition])]))).toBe(false);
    expect(
      hasAutoApprovalRuleWithoutInputs(stored([rule([ticketCondition, statusCondition("on-call", "Approved")])]))
    ).toBe(false);
    expect(hasAutoApprovalRuleWithoutInputs(stored([rule([])]))).toBe(false);
    expect(hasAutoApprovalRuleWithoutInputs(stored([]))).toBe(false);
    expect(hasAutoApprovalRuleWithoutInputs(undefined)).toBe(false);
  });
});

describe("areAutoApprovalInputsRequiredTogether", () => {
  const reads = (id: string, inputId: string): TStoredCondition => ({ ...statusCondition(id, "Approved"), inputId });
  const rule = (id: string, conditions: TStoredCondition[]) => ({ id, name: id, conditions });
  const stored = (rules: TStoredAutoApproval["rules"]): TStoredAutoApproval => ({
    inputs: [
      { id: "input-jira", connectionId: "connection-jira", subject: "submitted-ticket" },
      { id: "input-linear", connectionId: "connection-linear", subject: "submitted-issue" }
    ],
    rules
  });

  test("is true when every rule that reads a field reads all of them", () => {
    expect(
      areAutoApprovalInputsRequiredTogether(
        stored([
          rule("rule-1", [reads("jira", "input-jira"), reads("linear", "input-linear")]),
          rule("rule-2", [statusCondition("on-call", "Approved")])
        ])
      )
    ).toBe(true);
  });

  test("is false when a rule can approve with only some of the fields", () => {
    expect(
      areAutoApprovalInputsRequiredTogether(
        stored([rule("rule-1", [reads("jira", "input-jira")]), rule("rule-2", [reads("linear", "input-linear")])])
      )
    ).toBe(false);
    expect(
      areAutoApprovalInputsRequiredTogether(stored([rule("rule-1", [statusCondition("on-call", "Approved")])]))
    ).toBe(false);
    expect(areAutoApprovalInputsRequiredTogether(undefined)).toBe(false);
  });
});
