import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { TAiJudgeResult } from "@app/services/ai/ai-types";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";

import { RequesterCheckValueType, TRequesterCheckRequester } from "./auto-approval-requester-checks";
import { autoApprovalServiceFactory } from "./auto-approval-service";
import {
  AUTO_APPROVAL_AI_CONSTRAINT,
  AUTO_APPROVAL_AI_SUBJECT,
  AUTO_APPROVAL_REQUESTER_CONSTRAINT,
  AUTO_APPROVAL_REQUESTER_SUBJECT,
  AutoApprovalConstraintValue,
  TAutoApprovalAvailability,
  TAutoApprovalConditionConfig,
  TStoredAutoApproval
} from "./auto-approval-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/services/app-connection/app-connection-fns", () => ({
  decryptAppConnection: async (raw: unknown) => raw
}));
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
  const aiService = { getOrgAiModel: vi.fn(), runJudge: vi.fn(runJudge) };
  const service = autoApprovalServiceFactory({
    approvalPolicyAutoApprovalDAL: {} as never,
    appConnectionDAL: {
      findById: async (id: string) => ({ id, orgId: "org-1", projectId: null, app: "jira", name: "Jira" }),
      find: vi.fn()
    } as never,
    appConnectionService: {} as never,
    aiService: aiService as never,
    kmsDataKeyService: {} as never,
    gatewayV2Service: {} as never,
    gatewayPoolService: {} as never,
    membershipDAL: {} as never,
    userDAL: {} as never,
    groupDAL: {} as never,
    userGroupMembershipDAL: {} as never,
    identityDAL: {} as never,
    identityGroupMembershipDAL: {} as never
  });

  const evaluate = (rules: TStoredAutoApproval["rules"]) =>
    service.evaluate({
      stored: { inputs: [], rules },
      parsedInputs: [],
      isRecordUsed: async () => false,
      orgId: "org-1",
      projectId: "project-1",
      requester: { type: RequesterCheckValueType.User, id: "user-1" },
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

    expect(aiService.runJudge).not.toHaveBeenCalled();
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

    expect(aiService.runJudge).toHaveBeenCalledTimes(1);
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

    expect(aiService.runJudge).not.toHaveBeenCalled();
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

    expect(aiService.runJudge).toHaveBeenCalledTimes(1);
    expect(aiService.runJudge.mock.calls[0][0].deadline).toBe(1_030_000);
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
  const deployer = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e01";
  const scanner = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e02";
  const outsider = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e03";
  const user = (id: string) => `${RequesterCheckValueType.User}:${id}`;
  const group = (id: string) => `${RequesterCheckValueType.Group}:${id}`;
  const identity = (id: string) => `${RequesterCheckValueType.Identity}:${id}`;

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
    // deployer is a direct project member and scanner is one through a group
    directProjectIdentityIds = [deployer],
    groupProjectIdentityIds = [scanner],
    policyType = ApprovalPolicyType.PamAccess,
    tx = undefined as unknown
  } = {}) => {
    const groupLookupReaders: unknown[] = [];
    const service = autoApprovalServiceFactory({
      approvalPolicyAutoApprovalDAL: {} as never,
      appConnectionDAL: {} as never,
      appConnectionService: {} as never,
      aiService: { getOrgAiModel: vi.fn(), runJudge: vi.fn() } as never,
      kmsDataKeyService: {} as never,
      gatewayV2Service: {} as never,
      gatewayPoolService: {} as never,
      membershipDAL: {
        find: async (
          { $in }: { $in: { actorUserId?: string[]; actorGroupId?: string[]; actorIdentityId?: string[] } },
          opts?: { tx?: unknown }
        ) => {
          if ($in.actorGroupId) groupLookupReaders.push(opts?.tx);
          return [
            ...($in.actorUserId ?? [])
              .filter((id) => directProjectUserIds.includes(id))
              .map((actorUserId) => ({ actorUserId })),
            ...($in.actorIdentityId ?? [])
              .filter((id) => directProjectIdentityIds.includes(id))
              .map((actorIdentityId) => ({ actorIdentityId })),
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
        find: async ({ userId, $in }: { userId?: string; $in: { groupId: string[] } }, opts?: { tx?: unknown }) => {
          groupLookupReaders.push(opts?.tx);
          return userId
            ? $in.groupId.filter((id) => requesterGroupIds.includes(id)).map((groupId) => ({ groupId }))
            : [];
        },
        findUserGroupMembershipsInProjectByUserIds: async (userIds: string[]) =>
          userIds.filter((id) => groupProjectUserIds.includes(id))
      } as never,
      identityDAL: {
        find: async () => [
          { id: deployer, name: "ci-deployer" },
          { id: scanner, name: "scanner" }
        ]
      } as never,
      identityGroupMembershipDAL: {
        find: async ({ identityId, $in }: { identityId?: string; $in: { groupId: string[] } }) =>
          identityId ? $in.groupId.filter((id) => requesterGroupIds.includes(id)).map((groupId) => ({ groupId })) : [],
        findIdentityGroupMembershipsInProjectByIdentityIds: async (identityIds: string[]) =>
          identityIds.filter((id) => groupProjectIdentityIds.includes(id))
      } as never
    });

    const evaluateAs = (requester: TRequesterCheckRequester, conditions: TCondition[]) =>
      service.evaluate({
        stored: { inputs: [], rules: [{ id: "rule-1", name: "Direct access", conditions }] },
        parsedInputs: [],
        isRecordUsed: async () => false,
        orgId: "org-1",
        projectId: "project-1",
        requester,
        ctx: { requester: { email: "dev@acme.com" } },
        tx: tx as never
      });
    const evaluate = (requesterId: string, conditions: TCondition[]) =>
      evaluateAs({ type: RequesterCheckValueType.User, id: requesterId }, conditions);
    const evaluateAsIdentity = (identityId: string, conditions: TCondition[]) =>
      evaluateAs({ type: RequesterCheckValueType.Identity, id: identityId }, conditions);

    const validate = (conditions: { constraint: string; values: string[] }[]) =>
      service.validateConfig({
        projectId: "project-1",
        actor: actorContext({ principal: userPrincipal({ id: "admin-1" }), org: actorOrg({ id: "org-1" }) }),
        policyType,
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

    return { evaluate, evaluateAsIdentity, validate, groupLookupReaders };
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

  test("approves a machine identity the check names, and never a user with the same ID", async () => {
    const check = requesterCheck("c-1", [user(alice), identity(deployer)]);

    const asIdentity = await setupRequesterChecks().evaluateAsIdentity(deployer, [check]);
    expect(asIdentity.approvedByRuleId).toBe("rule-1");
    expect(conditionResult(asIdentity, "c-1")).toMatchObject({
      passed: true,
      description: "Requester is Alice Smith or ci-deployer"
    });

    const otherIdentity = await setupRequesterChecks().evaluateAsIdentity(scanner, [check]);
    expect(otherIdentity.approvedByRuleId).toBeNull();
    expect(conditionResult(otherIdentity, "c-1")).toMatchObject({
      passed: false,
      reason: "The requester isn't Alice Smith or ci-deployer"
    });

    const userWithIdentityId = await setupRequesterChecks().evaluate(deployer, [check]);
    expect(userWithIdentityId.approvedByRuleId).toBeNull();
    const identityWithUserId = await setupRequesterChecks().evaluateAsIdentity(alice, [check]);
    expect(identityWithUserId.approvedByRuleId).toBeNull();
  });

  test("approves a machine identity in a group the rule names while the group is a member of the project", async () => {
    const check = requesterCheck("c-1", [group(operations)]);

    const approved = await setupRequesterChecks({ requesterGroupIds: [operations] }).evaluateAsIdentity(deployer, [
      check
    ]);
    expect(approved.approvedByRuleId).toBe("rule-1");

    const notInGroup = await setupRequesterChecks().evaluateAsIdentity(deployer, [check]);
    expect(notInGroup.approvedByRuleId).toBeNull();

    const removed = await setupRequesterChecks({
      requesterGroupIds: [operations],
      projectGroupIds: [engineering]
    }).evaluateAsIdentity(deployer, [check]);
    expect(removed.approvedByRuleId).toBeNull();
  });

  test("saves machine identities of the project on a secret change policy only", async () => {
    const secretChange = setupRequesterChecks({ policyType: ApprovalPolicyType.SecretChange });

    const config = await secretChange.validate([
      { constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT, values: [user(alice), identity(deployer), identity(scanner)] }
    ]);
    expect(config.rules[0].conditions).toMatchObject([
      { connectionId: null, values: [user(alice), identity(deployer), identity(scanner)] }
    ]);

    await expect(
      secretChange.validate([{ constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT, values: [identity(outsider)] }])
    ).rejects.toThrow(`checks for machine identity '${outsider}', which isn't a member of the policy's project`);
    await expect(
      secretChange.validate([{ constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT, values: [deployer] }])
    ).rejects.toThrow(
      `takes users as 'user:<id>', groups as 'group:<id>' and machine identities as 'identity:<id>', and '${deployer}' is none of them`
    );

    await expect(
      setupRequesterChecks().validate([
        { constraint: AUTO_APPROVAL_REQUESTER_CONSTRAINT, values: [identity(deployer)] }
      ])
    ).rejects.toThrow("'Requester is' can't name machine identities on this type of policy");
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
    providers: { [AppConnection.Jira]: { "submitted-ticket": ["status"] } },
    requesterCheck: [],
    ai: []
  };

  const setupValidate = () => {
    const aiService = { getOrgAiModel: vi.fn().mockResolvedValue({ model: "claude-test" }), runJudge: vi.fn() };
    const service = autoApprovalServiceFactory({
      approvalPolicyAutoApprovalDAL: {} as never,
      appConnectionDAL: {} as never,
      appConnectionService: {
        validateAppConnectionUsageById: async (_apps: unknown, { connectionId }: { connectionId: string }) => ({
          id: connectionId,
          app: AppConnection.Jira,
          name: "Change tickets"
        })
      } as never,
      aiService: aiService as never,
      kmsDataKeyService: {} as never,
      gatewayV2Service: {} as never,
      gatewayPoolService: {} as never,
      membershipDAL: {} as never,
      userDAL: {} as never,
      groupDAL: {} as never,
      userGroupMembershipDAL: {} as never,
      identityDAL: {} as never,
      identityGroupMembershipDAL: {} as never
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

    return { aiService, validate };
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
        providers: { [AppConnection.IncidentIo]: { requester: ["on-call"] } },
        requesterCheck: [],
        ai: []
      })
    ).rejects.toThrow(
      "The Jira ticket field from Jira connection 'Change tickets' can't be used for auto-approval on this type of policy"
    );
    await expect(validate([], { providers: { [AppConnection.Jira]: {} }, requesterCheck: [], ai: [] })).rejects.toThrow(
      "can't be used for auto-approval on this type of policy"
    );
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
    const { aiService, validate } = setupValidate();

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
    expect(aiService.getOrgAiModel).not.toHaveBeenCalled();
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
          providers: { [AppConnection.Jira]: { "submitted-ticket": ["created-after"] } },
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
    providers: { [AppConnection.Jira]: { "submitted-ticket": ["status", "not-used-before"] } },
    requesterCheck: [],
    ai: []
  };

  const setupCatalog = () => {
    const service = autoApprovalServiceFactory({
      approvalPolicyAutoApprovalDAL: {} as never,
      appConnectionDAL: {} as never,
      appConnectionService: {
        listAvailableAppConnectionsForUser: async (app: AppConnection) =>
          app === AppConnection.Jira || app === AppConnection.IncidentIo
            ? [{ id: `${app}-connection`, name: `${app} connection`, app }]
            : [],
        validateAppConnectionUsageById: async (_apps: unknown, { connectionId }: { connectionId: string }) => ({
          id: connectionId,
          app: AppConnection.Jira,
          name: "Change tickets"
        })
      } as never,
      aiService: { getOrgAiModel: vi.fn().mockResolvedValue({ model: "claude-test" }), runJudge: vi.fn() } as never,
      kmsDataKeyService: {} as never,
      gatewayV2Service: {} as never,
      gatewayPoolService: {} as never,
      membershipDAL: {} as never,
      userDAL: {} as never,
      groupDAL: {} as never,
      userGroupMembershipDAL: {} as never,
      identityDAL: {} as never,
      identityGroupMembershipDAL: {} as never
    });
    return service;
  };

  test("lists every registered app, subject and check for the policy type when no availability is given", async () => {
    const catalog = await setupCatalog().getCatalog({
      projectId: "project-1",
      actor,
      policyType: ApprovalPolicyType.PamAccess
    });

    expect(catalog.apps).toEqual([AppConnection.Jira, AppConnection.IncidentIo]);
    expect(catalog.requesterApps).toEqual([AppConnection.IncidentIo]);
    expect(catalog.ai.model).toBe("claude-test");
    expect(catalog.connections.map((connection) => connection.app)).toEqual([
      AppConnection.Jira,
      AppConnection.IncidentIo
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

    expect(catalog.apps).toEqual([AppConnection.Jira]);
    expect(catalog.fieldApps).toEqual([AppConnection.Jira]);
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
        providers: { [AppConnection.Jira]: { "submitted-ticket": ["status", "created-after"] } },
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
    appConnectionDAL: {} as never,
    appConnectionService: {} as never,
    aiService: {} as never,
    kmsDataKeyService: {} as never,
    gatewayV2Service: {} as never,
    gatewayPoolService: {} as never,
    membershipDAL: {} as never,
    userDAL: {} as never,
    groupDAL: {} as never,
    userGroupMembershipDAL: {} as never,
    identityDAL: {} as never,
    identityGroupMembershipDAL: {} as never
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

describe("autoApprovalService checks that need another check", () => {
  const service = autoApprovalServiceFactory({
    approvalPolicyAutoApprovalDAL: {} as never,
    appConnectionDAL: {} as never,
    appConnectionService: {
      validateAppConnectionUsageById: async () => ({ app: "jira", name: "Jira" })
    } as never,
    aiService: { getOrgAiModel: vi.fn(), runJudge: vi.fn() } as never,
    kmsDataKeyService: {} as never,
    gatewayV2Service: {} as never,
    gatewayPoolService: {} as never,
    membershipDAL: {} as never,
    userDAL: {} as never,
    groupDAL: {} as never,
    userGroupMembershipDAL: {} as never,
    identityDAL: {} as never,
    identityGroupMembershipDAL: {} as never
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
