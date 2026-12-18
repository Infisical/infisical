import { ReadFrom } from "@app/domains/lib/data-access";
import { TAiJudgeResult } from "@app/domains/platform/ai/ce/module";
import { FakeAiService } from "@app/domains/platform/ai/ce/testing/fake-ai-service";
import { FakeOrgAiConfigService } from "@app/domains/platform/ai/ce/testing/fake-org-ai-config-service";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ApprovalPolicyType, ApproverType } from "@app/services/approval-policy/approval-policy-enums";

import { autoApprovalServiceFactory } from "./auto-approval-service";
import {
  AUTO_APPROVAL_AI_CONSTRAINT,
  AUTO_APPROVAL_AI_SUBJECT,
  AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT,
  AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT,
  AUTO_APPROVAL_REQUESTER_CONSTRAINT,
  AUTO_APPROVAL_REQUESTER_SUBJECT,
  AutoApprovalConstraintValue,
  SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY,
  TAutoApprovalAvailability,
  TAutoApprovalConditionConfig,
  TStoredAutoApproval
} from "./auto-approval-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("./auto-approval-providers", () => ({
  AUTO_APPROVAL_APPS: ["jira", "incident-io"],
  AUTO_APPROVAL_FIELD_APPS: ["jira"],
  AUTO_APPROVAL_REQUESTER_APPS: ["incident-io"],
  getAutoApprovalProvider: () => ({
    subjects: {
      "submitted-ticket": {
        label: "Jira ticket",
        input: { label: "Jira ticket", placeholder: "PAY-123", parse: (value: string) => value },
        resolve: async () => ({ status: "Approved" }),
        constraints: {
          status: { label: "has status", value: AutoApprovalConstraintValue.Many, test: () => ({ pass: true }) },
          assigned: {
            label: "is assigned to the requester",
            value: AutoApprovalConstraintValue.None,
            test: () => ({ pass: true })
          },
          "created-after": {
            label: "was created after the secret change",
            value: AutoApprovalConstraintValue.None,
            policyTypes: [ApprovalPolicyType.SecretChange],
            test: () => ({ pass: true })
          }
        }
      },
      ticket: {
        label: "Ticket",
        input: { label: "Ticket", placeholder: "T-1", parse: (value: string) => value },
        resolve: async () => ({}),
        constraints: {
          status: { label: "has status", value: AutoApprovalConstraintValue.Many, test: () => ({ pass: true }) },
          "set-by": {
            label: "had its status set by",
            value: AutoApprovalConstraintValue.Many,
            requires: [{ constraint: "status", name: "status", reason: "passes for any status" }],
            test: () => ({ pass: true })
          }
        }
      },
      [AUTO_APPROVAL_REQUESTER_SUBJECT]: {
        label: "Requester",
        resolve: async () => ({ status: "Approved" }),
        constraints: {
          status: {
            label: "has status",
            value: AutoApprovalConstraintValue.Many,
            test: (facts: { status: string }, values: string[]) =>
              values.includes(facts.status) ? { pass: true } : { pass: false, reason: `status is ${facts.status}` }
          }
        }
      }
    }
  })
}));

type TCondition = TStoredAutoApproval["rules"][number]["conditions"][number];

const aiCondition = (id: string): TCondition => ({
  id,
  inputId: null,
  connectionId: null,
  subject: AUTO_APPROVAL_AI_SUBJECT,
  constraint: AUTO_APPROVAL_AI_CONSTRAINT,
  values: [],
  prompt: "Approve if it looks fine",
  contextConnectionIds: []
});

const statusCondition = (id: string, status: string): TCondition => ({
  id,
  inputId: null,
  connectionId: "connection-1",
  subject: AUTO_APPROVAL_REQUESTER_SUBJECT,
  constraint: "status",
  values: [status],
  prompt: null,
  contextConnectionIds: []
});

const judge = (approve: boolean): TAiJudgeResult => ({
  approve,
  reason: approve ? "Looks fine" : "Not convinced",
  model: "claude-test",
  toolCalls: [],
  error: null
});

const setup = (runJudge: (args: { deadline?: number }) => Promise<TAiJudgeResult>) => {
  const aiService = new FakeAiService().answerJudge(runJudge);
  const orgAiConfigService = new FakeOrgAiConfigService();
  const service = autoApprovalServiceFactory({
    approvalPolicyAutoApprovalDAL: {} as never,
    connectionAccessService: {
      findById: async (id: string) => ({ id, orgId: "org-1", projectId: null, app: "jira", name: "Jira" }),
      reveal: async (id: string) => ({ id, orgId: "org-1", projectId: null, app: "jira", name: "Jira" }),
      findByIds: vi.fn()
    } as never,
    orgAiConfigService,
    aiService,
    gatewayConnectionService: {} as never,
    gatewayRoutingService: {} as never,
    membershipDAL: {} as never,
    userDAL: {} as never,
    groupDAL: {} as never,
    userGroupMembershipDAL: {} as never
  });

  const evaluate = (rules: TStoredAutoApproval["rules"]) =>
    service.evaluate({
      stored: { inputs: [], rules },
      parsedInputs: [],
      isRecordUsed: async () => false,
      orgId: "org-1",
      projectId: "project-1",
      requesterId: "user-1",
      ctx: { requester: { email: "dev@acme.com" } }
    });

  return { aiService, evaluate };
};

const conditionResult = (evidence: Awaited<ReturnType<ReturnType<typeof setup>["evaluate"]>>, id: string) =>
  evidence.rules.flatMap((rule) => rule.conditions).find((condition) => condition.id === id);

describe("autoApprovalService.evaluate AI conditions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("skips the AI when another condition in its rule failed", async () => {
    const { aiService, evaluate } = setup(async () => judge(true));

    const evidence = await evaluate([
      { id: "rule-1", name: "AI", conditions: [statusCondition("c-1", "Scheduled"), aiCondition("ai-1")] }
    ]);

    expect(aiService.judgeCalls).toHaveLength(0);
    expect(evidence.approvedByRuleId).toBeNull();
    expect(conditionResult(evidence, "ai-1")).toMatchObject({
      passed: false,
      reason: "Not reviewed because another condition in this rule didn't pass"
    });
  });

  test("skips the AI once an earlier rule approved", async () => {
    const { aiService, evaluate } = setup(async () => judge(true));

    const evidence = await evaluate([
      { id: "rule-1", name: "First AI", conditions: [aiCondition("ai-1")] },
      { id: "rule-2", name: "Second AI", conditions: [aiCondition("ai-2")] }
    ]);

    expect(aiService.judgeCalls).toHaveLength(1);
    expect(evidence.approvedByRuleId).toBe("rule-1");
    expect(conditionResult(evidence, "ai-2")).toMatchObject({
      passed: false,
      reason: "Not reviewed because another rule approved the request"
    });
  });

  test("skips the AI when a rule without AI already passes", async () => {
    const { aiService, evaluate } = setup(async () => judge(true));

    const evidence = await evaluate([
      { id: "rule-1", name: "AI", conditions: [aiCondition("ai-1")] },
      { id: "rule-2", name: "Status", conditions: [statusCondition("c-1", "Approved")] }
    ]);

    expect(aiService.judgeCalls).toHaveLength(0);
    expect(evidence.approvedByRuleId).toBe("rule-2");
  });

  test("shares one deadline across rules", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { aiService, evaluate } = setup(async () => {
      now += 26_000;
      return judge(false);
    });

    const evidence = await evaluate([
      { id: "rule-1", name: "First AI", conditions: [aiCondition("ai-1")] },
      { id: "rule-2", name: "Second AI", conditions: [aiCondition("ai-2")] }
    ]);

    expect(aiService.judgeCalls).toHaveLength(1);
    expect(aiService.judgeCalls[0].deadline).toBe(1_030_000);
    expect(evidence.approvedByRuleId).toBeNull();
    expect(conditionResult(evidence, "ai-2")).toMatchObject({
      passed: false,
      reason: "Not reviewed because the AI ran out of time on earlier rules"
    });
  });
});

describe("autoApprovalService requester checks", () => {
  const alice = "6f2f0c1e-6a0e-4c1e-9a43-3f1b6d1f2a01";
  const bob = "6f2f0c1e-6a0e-4c1e-9a43-3f1b6d1f2a02";
  const carol = "6f2f0c1e-6a0e-4c1e-9a43-3f1b6d1f2a03";
  const engineering = "0b7d3f6e-1c2a-4e5b-8d9f-1a2b3c4d5e01";
  const operations = "0b7d3f6e-1c2a-4e5b-8d9f-1a2b3c4d5e02";
  const user = (id: string) => `${ApproverType.User}:${id}`;
  const group = (id: string) => `${ApproverType.Group}:${id}`;

  const requesterCheck = (id: string, values: string[]): TCondition => ({
    id,
    inputId: null,
    connectionId: null,
    subject: AUTO_APPROVAL_REQUESTER_SUBJECT,
    constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT,
    values,
    prompt: null,
    contextConnectionIds: []
  });

  const setupRequesterChecks = ({
    requesterGroupIds = [] as string[],
    projectGroupIds = [engineering, operations],
    // alice is a direct project member and bob is one through a group
    directProjectUserIds = [alice],
    groupProjectUserIds = [bob],
    tx = undefined as unknown
  } = {}) => {
    const groupLookupReaders: unknown[] = [];
    const service = autoApprovalServiceFactory({
      approvalPolicyAutoApprovalDAL: {} as never,
      connectionAccessService: {} as never,
      orgAiConfigService: new FakeOrgAiConfigService(),
      aiService: new FakeAiService(),
      gatewayConnectionService: {} as never,
      gatewayRoutingService: {} as never,
      membershipDAL: {
        find: async (
          { $in }: { $in: { actorUserId?: string[]; actorGroupId?: string[] } },
          opts?: { tx?: unknown }
        ) => {
          if ($in.actorGroupId) groupLookupReaders.push(opts?.tx);
          return [
            ...($in.actorUserId ?? [])
              .filter((id) => directProjectUserIds.includes(id))
              .map((actorUserId) => ({ actorUserId })),
            ...($in.actorGroupId ?? [])
              .filter((id) => projectGroupIds.includes(id))
              .map((actorGroupId) => ({ actorGroupId }))
          ];
        }
      } as never,
      userDAL: {
        find: async () => [
          { id: alice, firstName: "Alice", lastName: "Smith", email: "alice@acme.com", username: "alice" },
          { id: bob, firstName: null, lastName: null, email: "bob@acme.com", username: "bob" }
        ]
      } as never,
      groupDAL: {
        find: async () => [
          { id: engineering, name: "Engineering" },
          { id: operations, name: "Operations" }
        ]
      } as never,
      userGroupMembershipDAL: {
        find: async ({ $in }: { $in: { groupId: string[] } }, opts?: { tx?: unknown }) => {
          groupLookupReaders.push(opts?.tx);
          return $in.groupId.filter((id) => requesterGroupIds.includes(id)).map((groupId) => ({ groupId }));
        },
        findUserGroupMembershipsInProjectByUserIds: async (userIds: string[]) =>
          userIds.filter((id) => groupProjectUserIds.includes(id))
      } as never
    });

    const evaluate = (requesterId: string, conditions: TCondition[]) =>
      service.evaluate({
        stored: { inputs: [], rules: [{ id: "rule-1", name: "Direct access", conditions }] },
        parsedInputs: [],
        isRecordUsed: async () => false,
        orgId: "org-1",
        projectId: "project-1",
        requesterId,
        ctx: { requester: { email: "dev@acme.com" } },
        tx: tx as never
      });

    const validate = (conditions: { constraint: string; values: string[] }[]) =>
      service.validateConfig({
        projectId: "project-1",
        actor: actorContext({ principal: userPrincipal({ id: "admin-1" }), org: actorOrg({ id: "org-1" }) }),
        policyType: ApprovalPolicyType.PamAccess,
        config: {
          inputs: [],
          rules: [
            {
              name: "Direct access",
              conditions: conditions.map((condition) => ({
                subject: AUTO_APPROVAL_REQUESTER_SUBJECT,
                ...condition
              }))
            }
          ]
        }
      });

    return { evaluate, validate, groupLookupReaders };
  };

  test("approves a user the check names or a member of a group it names, and describes them by name", async () => {
    const check = requesterCheck("c-1", [user(alice), group(engineering), user(bob)]);

    const asUser = await setupRequesterChecks().evaluate(alice, [check]);
    expect(asUser.approvedByRuleId).toBe("rule-1");
    expect(conditionResult(asUser, "c-1")).toMatchObject({
      passed: true,
      description: "Requester is Alice Smith or bob@acme.com or a member of Engineering"
    });

    const asMember = await setupRequesterChecks({ requesterGroupIds: [engineering] }).evaluate(carol, [check]);
    expect(asMember.approvedByRuleId).toBe("rule-1");

    const refused = await setupRequesterChecks().evaluate(carol, [check]);
    expect(refused.approvedByRuleId).toBeNull();
    expect(conditionResult(refused, "c-1")).toMatchObject({
      passed: false,
      reason: "The requester isn't Alice Smith or bob@acme.com or a member of Engineering"
    });
  });

  test("approves a member of a group the rule names while the group is a member of the project", async () => {
    const check = requesterCheck("c-1", [group(engineering), group(operations)]);

    const approved = await setupRequesterChecks({ requesterGroupIds: [operations] }).evaluate(carol, [check]);
    expect(approved.approvedByRuleId).toBe("rule-1");
    expect(conditionResult(approved, "c-1")).toMatchObject({
      description: "Requester is a member of Engineering or Operations"
    });

    const removed = await setupRequesterChecks({
      requesterGroupIds: [operations],
      projectGroupIds: [engineering]
    }).evaluate(carol, [check]);
    expect(removed.approvedByRuleId).toBeNull();
    expect(conditionResult(removed, "c-1")).toMatchObject({
      passed: false,
      reason: "The requester isn't a member of Engineering or Operations"
    });
  });

  test("reads the requester's groups through the reader it is given", async () => {
    const primary = { name: "primary" };
    const check = requesterCheck("c-1", [group(engineering)]);
    const { evaluate, groupLookupReaders } = setupRequesterChecks({ requesterGroupIds: [engineering], tx: primary });

    expect((await evaluate(carol, [check])).approvedByRuleId).toBe("rule-1");
    expect(groupLookupReaders).toEqual([primary, primary]);
  });

  test("saves checks without a connection, and refuses values that aren't the project's users or groups", async () => {
    const { validate } = setupRequesterChecks();

    const config = await validate([
      {
        constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT,
        values: [user(alice), ` ${user(alice)}`, user(bob), group(engineering)]
      }
    ]);
    expect(config.rules[0].conditions).toMatchObject([
      {
        connectionId: null,
        constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT,
        values: [user(alice), user(bob), group(engineering)]
      }
    ]);

    await expect(validate([{ constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT, values: [alice] }])).rejects.toThrow(
      `'Requester is' takes users as 'user:<id>' and groups as 'group:<id>', and '${alice}' is neither`
    );
    await expect(validate([{ constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT, values: [user(carol)] }])).rejects.toThrow(
      `checks for user '${carol}', who isn't a member of the policy's project`
    );
    await expect(
      validate([
        { constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT, values: [group("0b7d3f6e-1c2a-4e5b-8d9f-1a2b3c4d5e09")] }
      ])
    ).rejects.toThrow("which isn't a member of the policy's project");
    await expect(validate([{ constraint: "on-call", values: [user(alice)] }])).rejects.toThrow(
      "which is not a check on the requester's Infisical user or groups"
    );
  });
});

describe("autoApprovalService.validateConfig availability", () => {
  const JIRA_CONNECTION_ID = "6f0b6f8e-1f7a-4c1e-9f55-0d4a7d9f2b11";
  const ticketInput = { connectionId: JIRA_CONNECTION_ID, subject: "submitted-ticket" };
  const ticketCondition = (constraint: string, values: string[] = []): TAutoApprovalConditionConfig => ({
    connectionId: JIRA_CONNECTION_ID,
    subject: "submitted-ticket",
    constraint,
    values
  });
  const statusOnly: TAutoApprovalAvailability = {
    providers: { [AppConnectionProvider.Jira]: { "submitted-ticket": ["status"] } },
    requesterCheck: [],
    ai: []
  };

  const setupValidate = () => {
    const orgAiConfigService = new FakeOrgAiConfigService().setModel("org-1", {
      connectionId: "anthropic-1",
      connectionName: "Anthropic",
      model: "claude-test"
    });
    const service = autoApprovalServiceFactory({
      approvalPolicyAutoApprovalDAL: {} as never,
      connectionAccessService: {
        connectForProject: async (_apps: unknown, { connectionId }: { connectionId: string }) => ({
          id: connectionId,
          app: AppConnectionProvider.Jira,
          name: "Change tickets"
        })
      } as never,
      orgAiConfigService,
      aiService: new FakeAiService(),
      gatewayConnectionService: {} as never,
      gatewayRoutingService: {} as never,
      membershipDAL: {} as never,
      userDAL: {} as never,
      groupDAL: {} as never,
      userGroupMembershipDAL: {} as never
    });

    const validate = (
      conditions: TAutoApprovalConditionConfig[],
      availability?: TAutoApprovalAvailability,
      inputs = [ticketInput],
      policyType = ApprovalPolicyType.PamAccess
    ) =>
      service.validateConfig({
        projectId: "project-1",
        actor: actorContext({ principal: userPrincipal({ id: "admin-1" }), org: actorOrg({ id: "org-1" }) }),
        config: { inputs, rules: [{ name: "Approved change ticket", conditions }] },
        policyType,
        availability
      });

    return { orgAiConfigService, validate };
  };

  test("saves checks the availability lists", async () => {
    const { validate } = setupValidate();

    const config = await validate([ticketCondition("status", ["Approved"])], statusOnly);

    expect(config.rules[0].conditions).toMatchObject([{ constraint: "status", values: ["Approved"] }]);
  });

  test("refuses a request form field from a service or subject the availability leaves out", async () => {
    const { validate } = setupValidate();

    await expect(
      validate([], {
        providers: { [AppConnectionProvider.IncidentIo]: { requester: ["on-call"] } },
        requesterCheck: [],
        ai: []
      })
    ).rejects.toThrow(
      "The Jira ticket field from Jira connection 'Change tickets' can't be used for auto-approval on this type of policy"
    );
    await expect(
      validate([], { providers: { [AppConnectionProvider.Jira]: {} }, requesterCheck: [], ai: [] })
    ).rejects.toThrow("can't be used for auto-approval on this type of policy");
  });

  test("refuses a check the availability leaves out and names the ones it allows", async () => {
    const { validate } = setupValidate();

    await expect(validate([ticketCondition("assigned")], statusOnly)).rejects.toThrow(
      "Rule 'Approved change ticket': 'Jira ticket is assigned to the requester' from Jira can't be used for auto-approval on this type of policy. Use one of: has status"
    );
  });

  test("refuses a check on the requester's Infisical user or groups the availability leaves out", async () => {
    const { validate } = setupValidate();

    await expect(
      validate(
        [
          {
            subject: AUTO_APPROVAL_REQUESTER_SUBJECT,
            constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT,
            values: ["user:0b7d3f6e-1c2a-4e5b-8d9f-1a2b3c4d5e01"]
          }
        ],
        statusOnly,
        []
      )
    ).rejects.toThrow(
      "Rule 'Approved change ticket': 'Requester is' can't be used for auto-approval on this type of policy"
    );
  });

  test("refuses an AI check the availability leaves out without reading the organization's AI settings", async () => {
    const { orgAiConfigService, validate } = setupValidate();

    await expect(
      validate(
        [
          {
            subject: AUTO_APPROVAL_AI_SUBJECT,
            constraint: AUTO_APPROVAL_AI_CONSTRAINT,
            values: [],
            prompt: "Approve it"
          }
        ],
        statusOnly,
        []
      )
    ).rejects.toThrow(
      "Rule 'Approved change ticket' has an AI check, which can't be used for auto-approval on this type of policy"
    );
    expect(orgAiConfigService.modelLookups).toHaveLength(0);
  });

  test("refuses a device posture check when an availability is given", async () => {
    const { validate } = setupValidate();
    const deviceCondition: TAutoApprovalConditionConfig = {
      subject: AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT,
      constraint: AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT,
      values: []
    };

    await expect(
      validate([deviceCondition], SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY, [], ApprovalPolicyType.SecretChange)
    ).rejects.toThrow(
      "Rule 'Approved change ticket': 'Device passes the posture checks' can't be used for auto-approval on this type of policy"
    );
    await expect(validate([deviceCondition], undefined, [])).resolves.toMatchObject({
      rules: [{ conditions: [{ subject: AUTO_APPROVAL_DEVICE_POSTURE_SUBJECT }] }]
    });
  });

  test("allows every registered check when no availability is given", async () => {
    const { validate } = setupValidate();

    await expect(validate([ticketCondition("assigned")])).resolves.toMatchObject({
      rules: [{ conditions: [{ constraint: "assigned" }] }]
    });
  });

  test("refuses a check limited to another policy type", async () => {
    const { validate } = setupValidate();

    await expect(validate([ticketCondition("created-after")])).rejects.toThrow(
      "Rule 'Approved change ticket': 'Jira ticket was created after the secret change' from Jira can't be used for auto-approval on this type of policy"
    );
  });

  test("saves a check limited to the policy's own type", async () => {
    const { validate } = setupValidate();

    await expect(
      validate(
        [ticketCondition("created-after")],
        {
          providers: { [AppConnectionProvider.Jira]: { "submitted-ticket": ["created-after"] } },
          requesterCheck: [],
          ai: []
        },
        [ticketInput],
        ApprovalPolicyType.SecretChange
      )
    ).resolves.toMatchObject({ rules: [{ conditions: [{ constraint: "created-after", values: [] }] }] });
  });
});

describe("autoApprovalService catalog availability", () => {
  const actor = actorContext({ principal: userPrincipal({ id: "admin-1" }), org: actorOrg({ id: "org-1" }) });
  const jiraOnly: TAutoApprovalAvailability = {
    providers: { [AppConnectionProvider.Jira]: { "submitted-ticket": ["status", "not-used-before"] } },
    requesterCheck: [],
    ai: []
  };

  const setupCatalog = () => {
    const service = autoApprovalServiceFactory({
      approvalPolicyAutoApprovalDAL: {} as never,
      connectionAccessService: {
        listAvailable: async (app: AppConnectionProvider) =>
          app === AppConnectionProvider.Jira || app === AppConnectionProvider.IncidentIo
            ? [{ id: `${app}-connection`, name: `${app} connection`, app }]
            : [],
        connectForProject: async (_apps: unknown, { connectionId }: { connectionId: string }) => ({
          id: connectionId,
          app: AppConnectionProvider.Jira,
          name: "Change tickets"
        })
      } as never,
      orgAiConfigService: new FakeOrgAiConfigService().setModel("org-1", {
        connectionId: "anthropic-1",
        connectionName: "Anthropic",
        model: "claude-test"
      }),
      aiService: new FakeAiService(),
      gatewayConnectionService: {} as never,
      gatewayRoutingService: {} as never,
      membershipDAL: {} as never,
      userDAL: {} as never,
      groupDAL: {} as never,
      userGroupMembershipDAL: {} as never
    });
    return service;
  };

  test("lists every registered app, subject and check for the policy type when no availability is given", async () => {
    const catalog = await setupCatalog().getCatalog({
      projectId: "project-1",
      actor,
      policyType: ApprovalPolicyType.PamAccess
    });

    expect(catalog.apps).toEqual([AppConnectionProvider.Jira, AppConnectionProvider.IncidentIo]);
    expect(catalog.requesterApps).toEqual([AppConnectionProvider.IncidentIo]);
    expect(catalog.ai.model).toBe("claude-test");
    expect(catalog.connections.map((connection) => connection.app)).toEqual([
      AppConnectionProvider.Jira,
      AppConnectionProvider.IncidentIo
    ]);
    expect(catalog.connections[0].subjects.map((subject) => subject.id)).toEqual([
      "submitted-ticket",
      "ticket",
      AUTO_APPROVAL_REQUESTER_SUBJECT
    ]);
    expect(catalog.connections[0].subjects[0].constraints.map((constraint) => constraint.id)).toEqual([
      "status",
      "assigned",
      "not-used-before"
    ]);
  });

  test("leaves out the apps, subjects and checks the availability doesn't list", async () => {
    const catalog = await setupCatalog().getCatalog({
      projectId: "project-1",
      actor,
      policyType: ApprovalPolicyType.SecretChange,
      availability: jiraOnly
    });

    expect(catalog.apps).toEqual([AppConnectionProvider.Jira]);
    expect(catalog.fieldApps).toEqual([AppConnectionProvider.Jira]);
    expect(catalog.requesterApps).toEqual([]);
    expect(catalog.ai.model).toBeNull();
    expect(catalog.connections).toHaveLength(1);
    expect(catalog.connections[0].subjects).toHaveLength(1);
    expect(catalog.connections[0].subjects[0]).toMatchObject({
      id: "submitted-ticket",
      input: { label: "Jira ticket" }
    });
    expect(catalog.connections[0].subjects[0].constraints.map((constraint) => constraint.id)).toEqual([
      "status",
      "not-used-before"
    ]);
  });

  test("lists no values for a check the availability leaves out", async () => {
    const service = setupCatalog();
    const listOptions = (constraint: string) =>
      service.listOptions({
        projectId: "project-1",
        actor,
        connectionId: "jira-connection",
        subject: "submitted-ticket",
        constraint,
        siblings: {},
        selected: [],
        policyType: ApprovalPolicyType.SecretChange,
        availability: jiraOnly
      });

    await expect(listOptions("assigned")).resolves.toEqual({ options: [] });
  });

  test("lists a check limited to the policy's own type", async () => {
    const catalog = await setupCatalog().getCatalog({
      projectId: "project-1",
      actor,
      policyType: ApprovalPolicyType.SecretChange,
      availability: {
        providers: { [AppConnectionProvider.Jira]: { "submitted-ticket": ["status", "created-after"] } },
        requesterCheck: [],
        ai: []
      }
    });

    expect(catalog.connections[0].subjects[0].constraints.map((constraint) => constraint.id)).toEqual([
      "status",
      "created-after"
    ]);
  });
});

describe("autoApprovalService.hasRuleWithoutInputs", () => {
  const service = autoApprovalServiceFactory({
    approvalPolicyAutoApprovalDAL: {} as never,
    connectionAccessService: {} as never,
    orgAiConfigService: new FakeOrgAiConfigService(),
    aiService: new FakeAiService(),
    gatewayConnectionService: {} as never,
    gatewayRoutingService: {} as never,
    membershipDAL: {} as never,
    userDAL: {} as never,
    groupDAL: {} as never,
    userGroupMembershipDAL: {} as never
  });
  const ticketCondition: TCondition = { ...statusCondition("ticket", "Approved"), inputId: "input-1" };
  const rule = (conditions: TCondition[]) => ({ id: "rule-1", name: "Rule", conditions });
  const stored = (rules: TStoredAutoApproval["rules"]): TStoredAutoApproval => ({
    inputs: [{ id: "input-1", connectionId: "connection-1", subject: "submitted-ticket" }],
    rules
  });

  test("is true when one rule reads no request form field", () => {
    expect(
      service.hasRuleWithoutInputs(stored([rule([ticketCondition]), rule([statusCondition("on-call", "Approved")])]))
    ).toBe(true);
  });

  test("is false when every rule reads a request form field, has no conditions, or the policy has no rules", () => {
    expect(service.hasRuleWithoutInputs(stored([rule([ticketCondition])]))).toBe(false);
    expect(
      service.hasRuleWithoutInputs(stored([rule([ticketCondition, statusCondition("on-call", "Approved")])]))
    ).toBe(false);
    expect(service.hasRuleWithoutInputs(stored([rule([])]))).toBe(false);
    expect(service.hasRuleWithoutInputs(stored([]))).toBe(false);
    expect(service.hasRuleWithoutInputs(undefined)).toBe(false);
  });
});

describe("autoApprovalService.areInputsRequiredTogether", () => {
  const service = autoApprovalServiceFactory({
    approvalPolicyAutoApprovalDAL: {} as never,
    connectionAccessService: {} as never,
    orgAiConfigService: new FakeOrgAiConfigService(),
    aiService: new FakeAiService(),
    gatewayConnectionService: {} as never,
    gatewayRoutingService: {} as never,
    membershipDAL: {} as never,
    userDAL: {} as never,
    groupDAL: {} as never,
    userGroupMembershipDAL: {} as never
  });
  const reads = (id: string, inputId: string): TCondition => ({ ...statusCondition(id, "Approved"), inputId });
  const rule = (id: string, conditions: TCondition[]) => ({ id, name: id, conditions });
  const stored = (rules: TStoredAutoApproval["rules"]): TStoredAutoApproval => ({
    inputs: [
      { id: "input-jira", connectionId: "connection-jira", subject: "submitted-ticket" },
      { id: "input-linear", connectionId: "connection-linear", subject: "submitted-issue" }
    ],
    rules
  });

  test("is true when every rule that reads a field reads all of them", () => {
    expect(
      service.areInputsRequiredTogether(
        stored([
          rule("rule-1", [reads("jira", "input-jira"), reads("linear", "input-linear")]),
          rule("rule-2", [statusCondition("on-call", "Approved")])
        ])
      )
    ).toBe(true);
  });

  test("is false when a rule can approve with only some of the fields", () => {
    expect(
      service.areInputsRequiredTogether(
        stored([rule("rule-1", [reads("jira", "input-jira")]), rule("rule-2", [reads("linear", "input-linear")])])
      )
    ).toBe(false);
    expect(service.areInputsRequiredTogether(stored([rule("rule-1", [statusCondition("on-call", "Approved")])]))).toBe(
      false
    );
    expect(service.areInputsRequiredTogether(undefined)).toBe(false);
  });
});

describe("autoApprovalService checks that need another check", () => {
  const service = autoApprovalServiceFactory({
    approvalPolicyAutoApprovalDAL: {} as never,
    connectionAccessService: {
      connectForProject: async () => ({ app: "jira", name: "Jira" })
    } as never,
    orgAiConfigService: new FakeOrgAiConfigService(),
    aiService: new FakeAiService(),
    gatewayConnectionService: {} as never,
    gatewayRoutingService: {} as never,
    membershipDAL: {} as never,
    userDAL: {} as never,
    groupDAL: {} as never,
    userGroupMembershipDAL: {} as never
  });

  const validate = (constraints: string[]) =>
    service.validateConfig({
      projectId: "project-1",
      actor: actorContext({ principal: userPrincipal({ id: "admin-1" }), org: actorOrg({ id: "org-1" }) }),
      policyType: ApprovalPolicyType.PamAccess,
      config: {
        inputs: [{ connectionId: "connection-1", subject: "ticket" }],
        rules: [
          {
            name: "Lead sign-off",
            conditions: constraints.map((constraint) => ({
              connectionId: "connection-1",
              subject: "ticket",
              constraint,
              values: ["x"]
            }))
          }
        ]
      }
    });

  test("refuses a rule missing the check another check requires, and saves it once the check is there", async () => {
    await expect(validate(["set-by"])).rejects.toThrow(
      "Rule 'Lead sign-off': 'Ticket had its status set by' also needs 'Ticket has status' in the same rule. Without it, the check passes for any status."
    );
    await expect(validate(["set-by", "status"])).resolves.toMatchObject({ rules: [{ name: "Lead sign-off" }] });
  });
});

describe("autoApprovalService.evaluate loading a condition's connection", () => {
  const jiraConnection = { id: "connection-1", orgId: "org-1", projectId: null, app: "jira", name: "Jira" };

  const setupLoad = (summary: object = jiraConnection) => {
    const txReveal = vi.fn(async () => jiraConnection);
    const txFindById = vi.fn(async () => summary);
    const connectionAccessService = {
      findById: vi.fn(async () => summary),
      reveal: vi.fn(async () => jiraConnection),
      within: vi.fn(() => ({ findById: txFindById, reveal: txReveal }))
    };
    const service = autoApprovalServiceFactory({
      approvalPolicyAutoApprovalDAL: {} as never,
      connectionAccessService: connectionAccessService as never,
      orgAiConfigService: new FakeOrgAiConfigService(),
      aiService: new FakeAiService(),
      gatewayConnectionService: {} as never,
      gatewayRoutingService: {} as never,
      membershipDAL: {} as never,
      userDAL: {} as never,
      groupDAL: {} as never,
      userGroupMembershipDAL: {} as never
    });
    const evaluate = (tx?: object) =>
      service.evaluate({
        stored: {
          inputs: [],
          rules: [{ id: "rule-1", name: "Approved", conditions: [statusCondition("status", "Approved")] }]
        },
        parsedInputs: [],
        isRecordUsed: async () => false,
        orgId: "org-1",
        projectId: "project-1",
        requesterId: "user-1",
        ctx: { requester: { email: "dev@acme.com" } },
        tx: tx as never
      });
    return { connectionAccessService, txFindById, txReveal, evaluate };
  };

  // Secret change requests pass the pool to read the primary; only a transaction can be joined.
  test("reads the primary when handed the pool rather than a transaction", async () => {
    const { connectionAccessService, evaluate } = setupLoad();

    const evidence = await evaluate({});

    expect(connectionAccessService.within).not.toHaveBeenCalled();
    expect(connectionAccessService.findById).toHaveBeenCalledWith("connection-1", { readFrom: ReadFrom.Primary });
    expect(connectionAccessService.reveal).toHaveBeenCalledWith("connection-1", { readFrom: ReadFrom.Primary });
    expect(evidence.approvedByRuleId).toBe("rule-1");
  });

  test("joins the caller's transaction when handed one", async () => {
    const { connectionAccessService, txFindById, txReveal, evaluate } = setupLoad();

    const evidence = await evaluate({ isTransaction: true, executionPromise: Promise.resolve() });

    expect(connectionAccessService.within).toHaveBeenCalledOnce();
    expect(txFindById).toHaveBeenCalledWith("connection-1");
    expect(txReveal).toHaveBeenCalledWith("connection-1");
    expect(evidence.approvedByRuleId).toBe("rule-1");
  });

  test("never decrypts a connection from another org", async () => {
    const { connectionAccessService, evaluate } = setupLoad({ ...jiraConnection, orgId: "other-org" });

    const evidence = await evaluate();

    expect(connectionAccessService.reveal).not.toHaveBeenCalled();
    expect(evidence.approvedByRuleId).toBeNull();
  });
});
