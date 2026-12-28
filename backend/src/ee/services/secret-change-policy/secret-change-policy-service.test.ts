import { createMongoAbility } from "@casl/ability";
import { Knex } from "knex";
import { describe, expect, test, vi } from "vitest";

import { ProjectVersion } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { TPlanFeatures } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  ProjectPermissionActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { conditionsMatcher } from "@app/lib/casl";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { EnforcementLevel } from "@app/lib/types";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import {
  SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY,
  TAutoApprovalConfig,
  TStoredAutoApproval
} from "@app/services/approval-policy/auto-approval/auto-approval-types";
import { DelegatedApprovalPolicyType } from "@app/services/delegated-approval/delegated-approval-enums";

import { ApproverType, BypasserType } from "../access-approval-policy/access-approval-policy-types";
import { RequestState } from "../secret-change-request/secret-change-request-types";
import { TSecretChangePolicyRow } from "./secret-change-policy-dal";
import { toSecretChangePolicy } from "./secret-change-policy-fns";
import { secretChangePolicyServiceFactory } from "./secret-change-policy-service";

const mockConfig = vi.hoisted(() => ({ isCloud: false }));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => mockConfig
}));

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const ENV_DEV = { id: "env-dev", name: "Development", slug: "dev", projectId: PROJECT_ID };
const ENV_PROD = { id: "env-prod", name: "Production", slug: "prod", projectId: PROJECT_ID };
const TX = { isTx: true, executionPromise: Promise.resolve() } as unknown as Knex;

const allow = (action: ProjectPermissionActions) =>
  createMongoAbility<ProjectPermissionSet>([{ action, subject: ProjectPermissionSub.SecretApproval }], {
    conditionsMatcher
  });
const allowCreate = allow(ProjectPermissionActions.Create);
const allowEdit = allow(ProjectPermissionActions.Edit);
const allowDelete = allow(ProjectPermissionActions.Delete);
const allowRead = allow(ProjectPermissionActions.Read);
const denyAll = createMongoAbility<ProjectPermissionSet>([], { conditionsMatcher });

const toPolicyEnv = (env: typeof ENV_DEV) => ({ id: env.id, name: env.name, slug: env.slug });

const buildRow = (overrides: Partial<TSecretChangePolicyRow> = {}): TSecretChangePolicyRow => ({
  id: "policy-1",
  projectId: PROJECT_ID,
  organizationId: ORG_ID,
  type: ApprovalPolicyType.SecretChange,
  name: "dev-policy",
  isActive: true,
  maxRequestTtl: null,
  conditions: { version: 1, conditions: [] },
  constraints: { version: 1, constraints: { allowedSelfApprovals: true } },
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  bypassForMachineIdentities: false,
  enforcementLevel: EnforcementLevel.Hard,
  scopeType: null,
  scopeId: null,
  secretPath: "/",
  environments: [toPolicyEnv(ENV_DEV)],
  steps: [{ id: "step-1", stepNumber: 1, requiredApprovals: 1 }],
  approvers: [{ type: ApproverType.User, id: "user-1", username: "alice@example.com" }],
  bypassers: [],
  userApprovers: [{ userId: "user-1" }],
  ...overrides
});

const ctx = {
  actor: { principal: { type: ActorType.USER, id: "actor-1" }, org: { id: ORG_ID } } as unknown as TActorContext
};

type TMembership = { effectiveUserIds: string[]; effectiveGroupIds: string[] };
type TExistingPolicy = { id: string; environments: { id: string }[] };
type TFindFilter = { policyId?: string; projectId?: string; envId?: string; organizationId?: string };

// Only the collaborators the service touches; everything else is left undefined so an
// unexpected reach shows up as a crash rather than a silent pass.
const buildService = ({
  permission = allowCreate,
  plan = { secretApproval: true, secretsApprovalPoliciesPerEnvironmentLimit: 50 } as Partial<TPlanFeatures>,
  project = { id: PROJECT_ID, version: ProjectVersion.V3 } as { id: string; version: ProjectVersion } | null,
  envs = [ENV_DEV, ENV_PROD],
  users = [] as { id: string; username: string }[],
  existingPolicy = undefined as TExistingPolicy | undefined,
  memberships = [{ effectiveUserIds: ["user-1"], effectiveGroupIds: [] }] as TMembership[],
  rows = [buildRow()] as TSecretChangePolicyRow[],
  storedAutoApproval = new Map<string, TStoredAutoApproval>(),
  envPolicyCounts = {} as Record<string, number>
} = {}) => {
  const findEffectiveProjectSubjectsMembership = vi.fn();
  memberships.forEach((membership) => findEffectiveProjectSubjectsMembership.mockResolvedValueOnce(membership));

  const licenseService = new FakeLicenseService().setPlan(ORG_ID, plan as Partial<TPlanFeatures>);
  vi.spyOn(licenseService, "getPlan");

  const deps = {
    approvalPolicyDAL: {
      findByIdForUpdate: vi.fn((id: string) => Promise.resolve(rows.find((row) => row.id === id))),
      create: vi.fn((row: Record<string, unknown>) =>
        Promise.resolve({
          id: "policy-1",
          createdAt: new Date("2026-01-01"),
          updatedAt: new Date("2026-01-01"),
          ...row
        })
      ),
      updateById: vi.fn((id: string, row: Record<string, unknown>) =>
        Promise.resolve({ ...rows.find((el) => el.id === id), ...row })
      ),
      deleteById: vi.fn((id: string) => Promise.resolve(rows.find((row) => row.id === id))),
      transaction: vi.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb(TX)))
    },
    approvalPolicyStepsDAL: {
      create: vi.fn((row: Record<string, unknown>) => Promise.resolve({ id: "step-1", ...row })),
      updateById: vi.fn((id: string, row: Record<string, unknown>) => Promise.resolve({ id, ...row }))
    },
    approvalPolicyStepApproversDAL: {
      insertMany: vi.fn((rows_: unknown[]) => Promise.resolve(rows_)),
      delete: vi.fn().mockResolvedValue([])
    },
    approvalPolicyBypassersDAL: {
      insertMany: vi.fn((rows_: unknown[]) => Promise.resolve(rows_)),
      delete: vi.fn().mockResolvedValue([])
    },
    approvalPolicySecretEnvironmentDAL: {
      insertMany: vi.fn((rows_: unknown[]) => Promise.resolve(rows_)),
      delete: vi.fn().mockResolvedValue([]),
      findSecretChangePolicyByEnvIdsAndSecretPath: vi.fn().mockResolvedValue(existingPolicy),
      countPoliciesByEnvIds: vi.fn().mockResolvedValue(envPolicyCounts)
    },
    approvalRequestDAL: { update: vi.fn().mockResolvedValue([]) },
    secretChangePolicyDAL: {
      findSecretChangePolicies: vi.fn<(filter: TFindFilter, tx?: Knex) => Promise<TSecretChangePolicyRow[]>>(
        ({ policyId, projectId, envId, organizationId }) =>
          Promise.resolve(
            rows.filter(
              (row) =>
                (!policyId || row.id === policyId) &&
                (!projectId || row.projectId === projectId) &&
                (!organizationId || row.organizationId === organizationId) &&
                (!envId || row.environments.some((env) => env.id === envId))
            )
          )
      )
    },
    projectEnvDAL: {
      find: vi.fn(({ $in }: { $in: { slug: string[] } }) =>
        Promise.resolve(envs.filter((env) => $in.slug.includes(env.slug)))
      ),
      findOne: vi.fn(({ slug }: { slug: string }) => Promise.resolve(envs.find((env) => env.slug === slug)))
    },
    projectDAL: { findById: vi.fn().mockResolvedValue(project), findEffectiveProjectSubjectsMembership },
    userDAL: {
      find: vi.fn(({ $in }: { $in: { username: string[] } }) =>
        Promise.resolve(users.filter((user) => $in.username.includes(user.username)))
      )
    },
    secretsPermissionService: {
      getSecretsPermission: vi.fn().mockResolvedValue({
        permission: Permission.fromRules({ rules: permission.rules }),
        folderGrants: FolderGrants.none()
      })
    },
    licenseService,
    autoApprovalService: {
      validateConfig: vi.fn(({ config }: { config: TAutoApprovalConfig }) => Promise.resolve(config)),
      replaceConfig: vi.fn().mockResolvedValue(undefined),
      findByPolicyIds: vi.fn((policyIds: string[]) =>
        Promise.resolve(new Map([...storedAutoApproval].filter(([policyId]) => policyIds.includes(policyId))))
      ),
      toPolicyResponse: vi.fn((stored?: TStoredAutoApproval) => ({
        inputs: stored?.inputs ?? [],
        rules: stored?.rules ?? []
      })),
      getCatalog: vi.fn().mockResolvedValue({ apps: [], fieldApps: [], requesterApps: [], ai: {}, connections: [] }),
      listOptions: vi.fn().mockResolvedValue({ options: [{ value: "Done", label: "Done" }] })
    },
    alertLifecycleService: new FakeAlertLifecycleService()
  };

  const service = secretChangePolicyServiceFactory(
    deps as unknown as Parameters<typeof secretChangePolicyServiceFactory>[0]
  );
  return { service, deps };
};

type TService = ReturnType<typeof buildService>["service"];
type TCreateInput = Parameters<TService["createSecretApprovalPolicy"]>[0];
type TUpdateInput = Parameters<TService["updateSecretApprovalPolicy"]>[0];

const update = (service: TService, overrides: Partial<TUpdateInput> = {}) =>
  service.updateSecretApprovalPolicy({
    ...ctx,
    secretPolicyId: "policy-1",
    approvers: [{ type: ApproverType.User, id: "user-1" }],
    ...overrides
  });

const remove = (service: TService) => service.deleteSecretApprovalPolicy({ ...ctx, secretPolicyId: "policy-1" });

const expectNoWrites = (deps: ReturnType<typeof buildService>["deps"]) => {
  expect(deps.approvalPolicyDAL.updateById).not.toHaveBeenCalled();
  expect(deps.approvalPolicyStepsDAL.updateById).not.toHaveBeenCalled();
  expect(deps.approvalPolicyStepApproversDAL.delete).not.toHaveBeenCalled();
  expect(deps.approvalPolicySecretEnvironmentDAL.delete).not.toHaveBeenCalled();
  expect(deps.approvalPolicyBypassersDAL.delete).not.toHaveBeenCalled();
};

const create = (service: TService, overrides: Partial<TCreateInput> = {}) =>
  service.createSecretApprovalPolicy({
    ...ctx,
    projectId: PROJECT_ID,
    name: "dev-policy",
    approvals: 1,
    approvers: [{ type: ApproverType.User, id: "user-1" }],
    secretPath: "/",
    environment: "dev",
    enforcementLevel: EnforcementLevel.Hard,
    allowedSelfApprovals: true,
    enforceOnSecretImports: false,
    bypassForMachineIdentities: false,
    ...overrides
  });

describe("secretChangePolicy createSecretApprovalPolicy", () => {
  test("refuses a delegated approval system before touching anything", async () => {
    const { service, deps } = buildService();

    await expect(
      create(service, { delegatedApproval: { type: DelegatedApprovalPolicyType.ServiceNow, connectionId: "conn-1" } })
    ).rejects.toThrow("Only secret access policies can be handled by a delegated approval system");
    expect(deps.secretsPermissionService.getSecretsPermission).not.toHaveBeenCalled();
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects approvals greater than the number of user approvers", async () => {
    const { service, deps } = buildService();

    await expect(create(service, { approvals: 2 })).rejects.toThrow("Approvals cannot be greater than approvers");
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("skips the approvals count check when a group approver is present", async () => {
    const { service } = buildService({
      memberships: [{ effectiveUserIds: [], effectiveGroupIds: ["g-1"] }],
      rows: [buildRow({ steps: [{ id: "step-1", stepNumber: 1, requiredApprovals: 5 }] })]
    });

    await expect(
      create(service, { approvals: 5, approvers: [{ type: ApproverType.Group, id: "g-1" }] })
    ).resolves.toMatchObject({ approvals: 5 });
  });

  test("rejects an actor without create permission on secret approvals", async () => {
    const { service, deps } = buildService({ permission: denyAll });

    await expect(create(service)).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects when the plan does not include secret approvals", async () => {
    const { service, deps } = buildService({ plan: { secretApproval: false } });

    await expect(create(service)).rejects.toThrow("plan restriction");
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects a project that has not been upgraded to the latest secrets version", async () => {
    const { service, deps } = buildService({ project: { id: PROJECT_ID, version: ProjectVersion.V2 } });

    const result = create(service);
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow("upgraded to the latest secrets version");
    expect(deps.projectDAL.findById).toHaveBeenCalledWith(PROJECT_ID);
    expect(deps.licenseService.getPlan).not.toHaveBeenCalled();
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("reports a missing project as not found", async () => {
    const { service, deps } = buildService({ project: null });

    const result = create(service);
    await expect(result).rejects.toBeInstanceOf(NotFoundError);
    await expect(result).rejects.toThrow(`Project with ID '${PROJECT_ID}' not found`);
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects when no environment is provided", async () => {
    const { service } = buildService();

    await expect(create(service, { environment: undefined, environments: [] })).rejects.toThrow(
      "Must provide either environment or environments"
    );
  });

  test("rejects an environment slug that does not exist in the project", async () => {
    const { service } = buildService({ envs: [ENV_DEV] });

    const result = create(service, { environment: undefined, environments: ["dev", "prod"] });
    await expect(result).rejects.toBeInstanceOf(NotFoundError);
    await expect(result).rejects.toThrow("One or more environments not found: prod");
  });

  test("rejects a second policy on the same secret path and environment", async () => {
    const { service, deps } = buildService({
      existingPolicy: { id: "other-policy", environments: [{ id: ENV_DEV.id }] }
    });

    await expect(create(service)).rejects.toThrow("A policy for secret path '/' already exists in environment 'dev'");
    expect(deps.approvalPolicySecretEnvironmentDAL.findSecretChangePolicyByEnvIdsAndSecretPath).toHaveBeenCalledWith(
      { envIds: [ENV_DEV.id], secretPath: "/" },
      undefined
    );
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects a bypasser username that matches no user", async () => {
    const { service } = buildService();

    await expect(
      create(service, { bypassers: [{ type: BypasserType.User, username: "ghost@example.com" }] })
    ).rejects.toThrow("Invalid bypasser user: ghost@example.com");
  });

  test("rejects an approver username that matches no user", async () => {
    const { service } = buildService();

    await expect(
      create(service, { approvers: [{ type: ApproverType.User, username: "ghost@example.com" }] })
    ).rejects.toThrow("Invalid approver user: ghost@example.com");
  });

  test("rejects an approver who is not a project member", async () => {
    const { service, deps } = buildService({ memberships: [{ effectiveUserIds: [], effectiveGroupIds: [] }] });

    await expect(create(service)).rejects.toThrow("Some users are not members of the project: user-1");
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects an approver group that is not a project member", async () => {
    const { service } = buildService({ memberships: [{ effectiveUserIds: [], effectiveGroupIds: [] }] });

    await expect(create(service, { approvers: [{ type: ApproverType.Group, id: "g-1" }] })).rejects.toThrow(
      "Some groups are not members of the project: g-1"
    );
  });

  test("rejects a bypasser who is not a project member", async () => {
    const { service, deps } = buildService({
      memberships: [
        { effectiveUserIds: ["user-1"], effectiveGroupIds: [] },
        { effectiveUserIds: [], effectiveGroupIds: [] }
      ]
    });

    await expect(create(service, { bypassers: [{ type: BypasserType.User, id: "u-3" }] })).rejects.toThrow(
      "Some users are not members of the project: u-3"
    );
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("writes the policy, one step, approvers, bypassers and environment rows in one transaction", async () => {
    const { service, deps } = buildService({
      users: [{ id: "user-2", username: "bob@example.com" }],
      memberships: [
        { effectiveUserIds: ["user-1", "user-2"], effectiveGroupIds: ["g-1"] },
        { effectiveUserIds: ["u-3"], effectiveGroupIds: [] },
        { effectiveUserIds: [], effectiveGroupIds: ["g-2"] }
      ]
    });

    await create(service, {
      environment: undefined,
      environments: ["dev", "prod"],
      approvers: [
        { type: ApproverType.User, id: "user-1" },
        { type: ApproverType.User, username: "bob@example.com" },
        { type: ApproverType.Group, id: "g-1" }
      ],
      bypassers: [
        { type: BypasserType.User, id: "u-3" },
        { type: BypasserType.Group, id: "g-2" }
      ]
    });

    expect(deps.approvalPolicyDAL.create).toHaveBeenCalledWith(
      {
        projectId: PROJECT_ID,
        organizationId: ORG_ID,
        type: ApprovalPolicyType.SecretChange,
        name: "dev-policy",
        enforcementLevel: EnforcementLevel.Hard,
        bypassForMachineIdentities: false,
        conditions: { version: 1, conditions: [] },
        constraints: { version: 1, constraints: { allowedSelfApprovals: true, enforceOnSecretImports: false } },
        scopeType: null,
        scopeId: null
      },
      TX
    );
    expect(deps.approvalPolicyStepsDAL.create).toHaveBeenCalledWith(
      { policyId: "policy-1", stepNumber: 1, requiredApprovals: 1 },
      TX
    );
    expect(deps.approvalPolicyStepApproversDAL.insertMany).toHaveBeenCalledWith(
      [
        { policyStepId: "step-1", userId: "user-1", groupId: null },
        { policyStepId: "step-1", userId: "user-2", groupId: null },
        { policyStepId: "step-1", userId: null, groupId: "g-1" }
      ],
      TX
    );
    expect(deps.approvalPolicyBypassersDAL.insertMany).toHaveBeenCalledWith(
      [
        { policyId: "policy-1", userId: "u-3", groupId: null },
        { policyId: "policy-1", userId: null, groupId: "g-2" }
      ],
      TX
    );
    expect(deps.approvalPolicySecretEnvironmentDAL.insertMany).toHaveBeenCalledWith(
      [
        { policyId: "policy-1", envId: ENV_DEV.id, secretPath: "/" },
        { policyId: "policy-1", envId: ENV_PROD.id, secretPath: "/" }
      ],
      TX
    );
    expect(deps.projectDAL.findEffectiveProjectSubjectsMembership).toHaveBeenNthCalledWith(1, {
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      userIds: ["user-1", "user-2"],
      groupIds: ["g-1"]
    });
  });

  test("refuses a policy past the Infisical Cloud cap on approval policies per environment", async () => {
    mockConfig.isCloud = true;
    try {
      const { service, deps } = buildService({ envPolicyCounts: { "env-dev": 3, "env-prod": 50 } });

      const result = create(service, { environment: undefined, environments: ["dev", "prod"] });
      await expect(result).rejects.toBeInstanceOf(BadRequestError);
      await expect(result).rejects.toThrow("Environment 'prod' already has the maximum of 50 approval policies");
      expect(deps.approvalPolicySecretEnvironmentDAL.countPoliciesByEnvIds).toHaveBeenCalledWith(
        ["env-dev", "env-prod"],
        TX
      );
      expect(deps.approvalPolicyDAL.create).not.toHaveBeenCalled();
    } finally {
      mockConfig.isCloud = false;
    }
  });

  test("returns the policy re-read inside the transaction in the legacy shape", async () => {
    const row = buildRow({
      environments: [toPolicyEnv(ENV_DEV), toPolicyEnv(ENV_PROD)],
      bypassers: [{ type: BypasserType.Group, id: "g-2" }]
    });
    const { service, deps } = buildService({ rows: [row] });

    const policy = await create(service, { environment: undefined, environments: ["dev", "prod"] });

    expect(deps.secretChangePolicyDAL.findSecretChangePolicies).toHaveBeenLastCalledWith({ policyId: "policy-1" }, TX);
    expect(policy).toEqual({
      id: "policy-1",
      name: "dev-policy",
      secretPath: "/",
      approvals: 1,
      envId: ENV_DEV.id,
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
      enforcementLevel: EnforcementLevel.Hard,
      deletedAt: null,
      allowedSelfApprovals: true,
      enforceOnSecretImports: false,
      bypassForMachineIdentities: false,
      projectId: PROJECT_ID,
      environments: [toPolicyEnv(ENV_DEV), toPolicyEnv(ENV_PROD)],
      environment: toPolicyEnv(ENV_DEV),
      approvers: [{ type: ApproverType.User, id: "user-1", username: "alice@example.com" }],
      bypassers: [{ type: BypasserType.Group, id: "g-2" }],
      userApprovers: [{ userId: "user-1" }],
      autoApproval: { inputs: [], rules: [] }
    });
  });
});

describe("secretChangePolicy updateSecretApprovalPolicy", () => {
  test("refuses a delegated approval system before touching anything", async () => {
    const { service, deps } = buildService({ permission: allowEdit });

    await expect(
      update(service, { delegatedApproval: { type: DelegatedApprovalPolicyType.ServiceNow, connectionId: "conn-1" } })
    ).rejects.toThrow("Only secret access policies can be handled by a delegated approval system");
    expect(deps.secretChangePolicyDAL.findSecretChangePolicies).not.toHaveBeenCalled();
    expectNoWrites(deps);
  });

  test("rejects a policy id that does not live on the global approval system", async () => {
    const { service, deps } = buildService({ permission: allowEdit, rows: [] });

    const result = update(service);
    await expect(result).rejects.toBeInstanceOf(NotFoundError);
    await expect(result).rejects.toThrow("Secret approval policy with ID 'policy-1' not found");
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("looks the policy up within the actor's organization", async () => {
    const { service, deps } = buildService({ permission: allowEdit, rows: [buildRow({ organizationId: "org-2" })] });

    await expect(update(service)).rejects.toBeInstanceOf(NotFoundError);
    expect(deps.secretChangePolicyDAL.findSecretChangePolicies).toHaveBeenCalledWith({
      policyId: "policy-1",
      organizationId: ORG_ID
    });
  });

  test("rejects an actor without edit permission on secret approvals", async () => {
    const { service, deps } = buildService({ permission: denyAll });

    await expect(update(service)).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects when the plan does not include secret approvals", async () => {
    const { service, deps } = buildService({ permission: allowEdit, plan: { secretApproval: false } });

    await expect(update(service)).rejects.toThrow(
      "Failed to update secret approval policy due to plan restriction. Upgrade plan to update secret approval policy."
    );
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects approvals greater than the number of user approvers", async () => {
    const { service, deps } = buildService({ permission: allowEdit });

    await expect(update(service, { approvals: 2 })).rejects.toThrow("Approvals cannot be greater than approvers");
    expectNoWrites(deps);
  });

  test("rejects an environment slug that does not exist in the project", async () => {
    const { service, deps } = buildService({ permission: allowEdit, envs: [ENV_DEV] });

    const result = update(service, { environments: ["dev", "staging"] });
    await expect(result).rejects.toBeInstanceOf(NotFoundError);
    await expect(result).rejects.toThrow("One or more environments not found: staging");
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects an empty environment list", async () => {
    const { service, deps } = buildService({ permission: allowEdit });

    await expect(update(service, { environments: [] })).rejects.toThrow("At least one environment must be provided");
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects moving onto a path another global approval system policy already governs, excluding itself", async () => {
    const { service, deps } = buildService({
      permission: allowEdit,
      existingPolicy: { id: "other-policy", environments: [{ id: ENV_DEV.id }] }
    });

    await expect(update(service, { secretPath: "/shared" })).rejects.toThrow(
      "A policy for secret path '/shared' already exists in environment 'dev'"
    );
    expect(deps.approvalPolicySecretEnvironmentDAL.findSecretChangePolicyByEnvIdsAndSecretPath).toHaveBeenCalledWith(
      { envIds: [ENV_DEV.id], secretPath: "/shared", excludePolicyId: "policy-1" },
      TX
    );
    expectNoWrites(deps);
  });

  test("rejects an approver who is not a project member", async () => {
    const { service, deps } = buildService({
      permission: allowEdit,
      memberships: [{ effectiveUserIds: [], effectiveGroupIds: [] }]
    });

    await expect(update(service)).rejects.toThrow("Some users are not members of the project: user-1");
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
  });

  test("locks the policy row before reading its state and rewriting it", async () => {
    const { service, deps } = buildService({ permission: allowEdit });

    await update(service, { secretPath: "/moved" });

    expect(deps.approvalPolicyDAL.findByIdForUpdate).toHaveBeenCalledWith("policy-1", TX);
    const lockOrder = deps.approvalPolicyDAL.findByIdForUpdate.mock.invocationCallOrder[0];
    const stateRead = deps.secretChangePolicyDAL.findSecretChangePolicies.mock.calls.findIndex(([, tx]) => tx === TX);
    expect(deps.secretChangePolicyDAL.findSecretChangePolicies.mock.calls[stateRead]).toEqual([
      { policyId: "policy-1" },
      TX
    ]);
    expect(lockOrder).toBeLessThan(
      deps.secretChangePolicyDAL.findSecretChangePolicies.mock.invocationCallOrder[stateRead]
    );
    expect(lockOrder).toBeLessThan(
      deps.approvalPolicySecretEnvironmentDAL.findSecretChangePolicyByEnvIdsAndSecretPath.mock.invocationCallOrder[0]
    );
    expect(lockOrder).toBeLessThan(deps.approvalPolicyStepApproversDAL.delete.mock.invocationCallOrder[0]);
  });

  test("rejects when the policy is deleted between the lookup and the lock", async () => {
    const { service, deps } = buildService({ permission: allowEdit });
    deps.approvalPolicyDAL.findByIdForUpdate.mockResolvedValue(undefined);

    await expect(update(service)).rejects.toBeInstanceOf(NotFoundError);
    expectNoWrites(deps);
  });

  test("rewrites only approvers and bypassers when no policy field changes", async () => {
    const { service, deps } = buildService({ permission: allowEdit });

    const policy = await update(service);

    expect(deps.approvalPolicyDAL.updateById).not.toHaveBeenCalled();
    expect(deps.approvalPolicyStepsDAL.updateById).not.toHaveBeenCalled();
    expect(deps.approvalPolicySecretEnvironmentDAL.delete).not.toHaveBeenCalled();
    expect(deps.approvalPolicySecretEnvironmentDAL.insertMany).not.toHaveBeenCalled();
    expect(deps.approvalPolicyStepApproversDAL.delete).toHaveBeenCalledWith({ policyStepId: "step-1" }, TX);
    expect(deps.approvalPolicyStepApproversDAL.insertMany).toHaveBeenCalledWith(
      [{ policyStepId: "step-1", userId: "user-1", groupId: null }],
      TX
    );
    expect(deps.approvalPolicyBypassersDAL.delete).toHaveBeenCalledWith({ policyId: "policy-1" }, TX);
    expect(deps.approvalPolicyBypassersDAL.insertMany).toHaveBeenCalledWith([], TX);
    expect(policy).toMatchObject({
      id: "policy-1",
      secretPath: "/",
      approvals: 1,
      environments: [toPolicyEnv(ENV_DEV)]
    });
  });

  test("turns on import replication without touching self-approval", async () => {
    const { service, deps } = buildService({
      permission: allowEdit,
      rows: [buildRow({ constraints: { version: 1, constraints: { allowedSelfApprovals: false } } })]
    });

    await update(service, { enforceOnSecretImports: true });

    expect(deps.approvalPolicyDAL.updateById).toHaveBeenCalledWith(
      "policy-1",
      { constraints: { version: 1, constraints: { allowedSelfApprovals: false, enforceOnSecretImports: true } } },
      TX
    );
  });

  test("rewrites the policy, step, approvers, environments and bypassers in one transaction", async () => {
    const updatedRow = buildRow({
      name: "renamed",
      enforcementLevel: EnforcementLevel.Soft,
      bypassForMachineIdentities: true,
      constraints: { version: 1, constraints: { allowedSelfApprovals: false } },
      secretPath: "/new",
      environments: [toPolicyEnv(ENV_DEV), toPolicyEnv(ENV_PROD)],
      steps: [{ id: "step-1", stepNumber: 1, requiredApprovals: 2 }],
      approvers: [
        { type: ApproverType.User, id: "user-1", username: "alice@example.com" },
        { type: ApproverType.User, id: "user-2", username: "bob@example.com" },
        { type: ApproverType.Group, id: "g-1" }
      ],
      bypassers: [{ type: BypasserType.User, id: "u-3", username: "carol@example.com" }],
      userApprovers: [{ userId: "user-1" }, { userId: "user-2" }, { userId: "user-9" }]
    });
    const { service, deps } = buildService({
      permission: allowEdit,
      users: [{ id: "user-2", username: "bob@example.com" }],
      memberships: [
        { effectiveUserIds: ["user-1", "user-2"], effectiveGroupIds: ["g-1"] },
        { effectiveUserIds: ["u-3"], effectiveGroupIds: [] }
      ],
      rows: [updatedRow]
    });

    const policy = await update(service, {
      name: "renamed",
      approvals: 2,
      enforcementLevel: EnforcementLevel.Soft,
      allowedSelfApprovals: false,
      bypassForMachineIdentities: true,
      secretPath: "/new",
      environments: ["dev", "prod"],
      approvers: [
        { type: ApproverType.User, id: "user-1" },
        { type: ApproverType.User, username: "bob@example.com" },
        { type: ApproverType.Group, id: "g-1" }
      ],
      bypassers: [{ type: BypasserType.User, id: "u-3" }]
    });

    expect(deps.approvalPolicyDAL.updateById).toHaveBeenCalledWith(
      "policy-1",
      {
        name: "renamed",
        enforcementLevel: EnforcementLevel.Soft,
        bypassForMachineIdentities: true,
        constraints: { version: 1, constraints: { allowedSelfApprovals: false } }
      },
      TX
    );
    expect(deps.approvalPolicyStepsDAL.updateById).toHaveBeenCalledWith("step-1", { requiredApprovals: 2 }, TX);
    expect(deps.approvalPolicyStepApproversDAL.delete).toHaveBeenCalledWith({ policyStepId: "step-1" }, TX);
    expect(deps.approvalPolicyStepApproversDAL.insertMany).toHaveBeenCalledWith(
      [
        { policyStepId: "step-1", userId: "user-1", groupId: null },
        { policyStepId: "step-1", userId: "user-2", groupId: null },
        { policyStepId: "step-1", userId: null, groupId: "g-1" }
      ],
      TX
    );
    expect(deps.approvalPolicySecretEnvironmentDAL.delete).toHaveBeenCalledWith({ policyId: "policy-1" }, TX);
    expect(deps.approvalPolicySecretEnvironmentDAL.insertMany).toHaveBeenCalledWith(
      [
        { policyId: "policy-1", envId: ENV_DEV.id, secretPath: "/new" },
        { policyId: "policy-1", envId: ENV_PROD.id, secretPath: "/new" }
      ],
      TX
    );
    expect(deps.approvalPolicyBypassersDAL.delete).toHaveBeenCalledWith({ policyId: "policy-1" }, TX);
    expect(deps.approvalPolicyBypassersDAL.insertMany).toHaveBeenCalledWith(
      [{ policyId: "policy-1", userId: "u-3", groupId: null }],
      TX
    );
    expect(deps.secretChangePolicyDAL.findSecretChangePolicies).toHaveBeenLastCalledWith({ policyId: "policy-1" }, TX);
    expect(policy).toEqual({ ...toSecretChangePolicy(updatedRow), autoApproval: { inputs: [], rules: [] } });
  });

  test("rewrites the environment rows with the current environments when only the path changes", async () => {
    const { service, deps } = buildService({
      permission: allowEdit,
      rows: [buildRow({ environments: [toPolicyEnv(ENV_DEV), toPolicyEnv(ENV_PROD)] })]
    });

    await update(service, { secretPath: "/moved" });

    expect(deps.projectEnvDAL.find).not.toHaveBeenCalled();
    expect(deps.approvalPolicySecretEnvironmentDAL.insertMany).toHaveBeenCalledWith(
      [
        { policyId: "policy-1", envId: ENV_DEV.id, secretPath: "/moved" },
        { policyId: "policy-1", envId: ENV_PROD.id, secretPath: "/moved" }
      ],
      TX
    );
  });

  test("refuses moving a policy into an environment at the Infisical Cloud cap", async () => {
    mockConfig.isCloud = true;
    try {
      const { service, deps } = buildService({
        permission: allowEdit,
        envPolicyCounts: { "env-prod": 50 }
      });

      const result = update(service, { environments: ["prod"], secretPath: "/other" });
      await expect(result).rejects.toBeInstanceOf(BadRequestError);
      await expect(result).rejects.toThrow("Environment 'prod' already has the maximum of 50 approval policies");
      expect(deps.approvalPolicySecretEnvironmentDAL.countPoliciesByEnvIds).toHaveBeenCalledWith(["env-prod"], TX);
      expect(deps.approvalPolicySecretEnvironmentDAL.delete).not.toHaveBeenCalled();
    } finally {
      mockConfig.isCloud = false;
    }
  });

  test("keeps a policy editable in an environment already over the Infisical Cloud cap", async () => {
    mockConfig.isCloud = true;
    try {
      const { service, deps } = buildService({
        permission: allowEdit,
        envPolicyCounts: { "env-dev": 80 }
      });

      await update(service, { environments: ["dev"], secretPath: "/moved" });

      expect(deps.approvalPolicySecretEnvironmentDAL.countPoliciesByEnvIds).not.toHaveBeenCalled();
      expect(deps.approvalPolicySecretEnvironmentDAL.insertMany).toHaveBeenCalledWith(
        [{ policyId: "policy-1", envId: ENV_DEV.id, secretPath: "/moved" }],
        TX
      );
    } finally {
      mockConfig.isCloud = false;
    }
  });

  test("recreates the approval step when the policy has none", async () => {
    const { service, deps } = buildService({ permission: allowEdit, rows: [buildRow({ steps: [] })] });

    await update(service, { approvals: 1 });

    expect(deps.approvalPolicyStepsDAL.create).toHaveBeenCalledWith(
      { policyId: "policy-1", stepNumber: 1, requiredApprovals: 1 },
      TX
    );
    expect(deps.approvalPolicyStepsDAL.updateById).not.toHaveBeenCalled();
  });
});

describe("secretChangePolicy deleteSecretApprovalPolicy", () => {
  test("rejects a policy id that does not live on the global approval system", async () => {
    const { service, deps } = buildService({ permission: allowDelete, rows: [] });

    await expect(remove(service)).rejects.toBeInstanceOf(NotFoundError);
    expect(deps.approvalRequestDAL.update).not.toHaveBeenCalled();
    expect(deps.approvalPolicyDAL.deleteById).not.toHaveBeenCalled();
  });

  test("rejects an actor without delete permission on secret approvals", async () => {
    const { service, deps } = buildService({ permission: denyAll });

    await expect(remove(service)).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(deps.approvalRequestDAL.update).not.toHaveBeenCalled();
    expect(deps.approvalPolicyDAL.deleteById).not.toHaveBeenCalled();
  });

  test("reports a policy deleted before the lock was taken as not found and writes nothing", async () => {
    const { service, deps } = buildService({ permission: allowDelete });
    deps.approvalPolicyDAL.findByIdForUpdate.mockResolvedValueOnce(undefined);

    await expect(remove(service)).rejects.toBeInstanceOf(NotFoundError);
    expect(deps.approvalRequestDAL.update).not.toHaveBeenCalled();
    expect(deps.approvalPolicyDAL.deleteById).not.toHaveBeenCalled();
  });

  test("locks the policy, closes its open requests and hard-deletes it in one transaction, skipping the plan check", async () => {
    const { service, deps } = buildService({ permission: allowDelete });

    const policy = await remove(service);

    expect(deps.licenseService.getPlan).not.toHaveBeenCalled();
    expect(deps.approvalPolicyDAL.findByIdForUpdate).toHaveBeenCalledWith("policy-1", TX);
    expect(deps.approvalRequestDAL.update).toHaveBeenCalledWith(
      { policyId: "policy-1", status: RequestState.Open },
      { status: RequestState.Closed },
      TX
    );
    expect(deps.approvalPolicyDAL.deleteById).toHaveBeenCalledWith("policy-1", TX);
    const [reap] = deps.alertLifecycleService.deletedForDeletedResource;
    expect(reap).toMatchObject({ resourceType: "secret.change-policy", resourceId: "policy-1" });
    expect(reap.transaction).not.toBeNull();
    const [lockOrder] = deps.approvalPolicyDAL.findByIdForUpdate.mock.invocationCallOrder;
    const [closeOrder] = deps.approvalRequestDAL.update.mock.invocationCallOrder;
    const [deleteOrder] = deps.approvalPolicyDAL.deleteById.mock.invocationCallOrder;
    expect(lockOrder).toBeLessThan(closeOrder);
    expect(closeOrder).toBeLessThan(deleteOrder);
    expect(policy).toMatchObject({
      id: "policy-1",
      secretPath: "/",
      approvals: 1,
      allowedSelfApprovals: true,
      projectId: PROJECT_ID,
      environments: [toPolicyEnv(ENV_DEV)],
      environment: toPolicyEnv(ENV_DEV),
      approvers: [{ type: ApproverType.User, id: "user-1", username: "alice@example.com" }]
    });
    expect(policy.deletedAt).toBeInstanceOf(Date);
  });
});

describe("secretChangePolicy getSecretApprovalPolicyById", () => {
  const getById = (service: TService) => service.getSecretApprovalPolicyById({ ...ctx, sapId: "policy-1" });

  test("looks the policy up within the actor's organization and reports a miss as not found", async () => {
    const { service, deps } = buildService({ permission: allowRead, rows: [] });

    const result = getById(service);
    await expect(result).rejects.toBeInstanceOf(NotFoundError);
    await expect(result).rejects.toThrow("Secret approval policy with ID 'policy-1' not found");
    expect(deps.secretChangePolicyDAL.findSecretChangePolicies).toHaveBeenCalledWith({
      policyId: "policy-1",
      organizationId: ORG_ID
    });
    expect(deps.secretsPermissionService.getSecretsPermission).not.toHaveBeenCalled();
  });

  test("rejects an actor without read permission on secret approvals", async () => {
    const { service } = buildService({ permission: denyAll });

    await expect(getById(service)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("returns the policy in the legacy shape", async () => {
    const row = buildRow();
    const { service, deps } = buildService({ permission: allowRead, rows: [row] });

    await expect(getById(service)).resolves.toEqual({
      ...toSecretChangePolicy(row),
      autoApproval: { inputs: [], rules: [] }
    });
    expect(deps.secretsPermissionService.getSecretsPermission).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID })
    );
  });
});

describe("secretChangePolicy getSecretApprovalPolicyByProjectId", () => {
  test("rejects an actor without read permission on secret approvals", async () => {
    const { service } = buildService({ permission: denyAll });

    await expect(service.getSecretApprovalPolicyByProjectId({ ...ctx, projectId: PROJECT_ID })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
  });

  test("lists the project's policies oldest first", async () => {
    const newer = buildRow({ id: "policy-2", createdAt: new Date("2026-03-01") });
    const older = buildRow({ id: "policy-1", createdAt: new Date("2026-01-01") });
    const { service, deps } = buildService({ permission: allowRead, rows: [newer, older] });

    const policies = await service.getSecretApprovalPolicyByProjectId({ ...ctx, projectId: PROJECT_ID });

    expect(policies.map((policy) => policy.id)).toEqual(["policy-1", "policy-2"]);
    expect(deps.secretChangePolicyDAL.findSecretChangePolicies).toHaveBeenCalledWith({ projectId: PROJECT_ID });
  });
});

describe("secretChangePolicy getSecretApprovalPolicy", () => {
  test("reports an unknown environment slug as not found", async () => {
    const { service } = buildService({ envs: [ENV_DEV] });

    await expect(service.getSecretApprovalPolicy(PROJECT_ID, "prod", "/")).rejects.toBeInstanceOf(NotFoundError);
  });

  test("picks the exact path over a glob that also matches", async () => {
    const glob = buildRow({ id: "glob", secretPath: "/app/**" });
    const exact = buildRow({ id: "exact", secretPath: "/app/api" });
    const { service, deps } = buildService({ rows: [glob, exact] });

    const policy = await service.getSecretApprovalPolicy(PROJECT_ID, "dev", "/app/api/", TX);

    expect(policy?.id).toBe("exact");
    expect(deps.secretChangePolicyDAL.findSecretChangePolicies).toHaveBeenCalledWith({ envId: ENV_DEV.id }, TX);
  });

  test("returns nothing when no policy governs the path", async () => {
    const { service } = buildService({ rows: [buildRow({ secretPath: "/other" })] });

    await expect(service.getSecretApprovalPolicy(PROJECT_ID, "dev", "/app")).resolves.toBeUndefined();
  });

  test("resolves each requested path on its own", async () => {
    const { service } = buildService({
      rows: [buildRow({ id: "app", secretPath: "/app" }), buildRow({ id: "db", secretPath: "/db" })]
    });

    const byPath = await service.getSecretApprovalPolicyByPaths(PROJECT_ID, "dev", ["/app", "/db", "/none"]);

    expect([...byPath.entries()].map(([path, policy]) => [path, policy.id])).toEqual([
      ["/app", "app"],
      ["/db", "db"]
    ]);
  });
});

const JIRA_CONNECTION_ID = "6f0b6f8e-1f7a-4c1e-9f55-0d4a7d9f2b11";

const autoApprovalConfig: TAutoApprovalConfig = {
  inputs: [{ connectionId: JIRA_CONNECTION_ID, subject: "submitted-ticket" }],
  rules: [
    {
      name: "Approved change ticket",
      conditions: [
        { connectionId: JIRA_CONNECTION_ID, subject: "submitted-ticket", constraint: "status", values: ["Approved"] },
        { connectionId: JIRA_CONNECTION_ID, subject: "submitted-ticket", constraint: "not-used-before", values: [] }
      ]
    }
  ]
};

const storedAutoApproval: TStoredAutoApproval = {
  inputs: [{ id: "input-1", connectionId: JIRA_CONNECTION_ID, subject: "submitted-ticket" }],
  rules: [
    {
      id: "rule-1",
      name: "Approved change ticket",
      conditions: [
        {
          id: "condition-1",
          inputId: "input-1",
          connectionId: JIRA_CONNECTION_ID,
          subject: "submitted-ticket",
          constraint: "status",
          values: ["Approved"],
          prompt: null,
          contextConnectionIds: []
        }
      ]
    }
  ]
};

describe("secretChangePolicy auto-approval", () => {
  test("validates the rules against what secret change policies may use and saves them in the policy's transaction", async () => {
    const { service, deps } = buildService({ storedAutoApproval: new Map([["policy-1", storedAutoApproval]]) });

    const policy = await create(service, { autoApproval: autoApprovalConfig });

    expect(deps.autoApprovalService.validateConfig).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      config: autoApprovalConfig,
      actor: ctx.actor,
      policyType: ApprovalPolicyType.SecretChange,
      availability: SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY
    });
    expect(deps.autoApprovalService.replaceConfig).toHaveBeenCalledWith("policy-1", autoApprovalConfig, TX);
    expect(deps.autoApprovalService.findByPolicyIds).toHaveBeenCalledWith(["policy-1"], TX);
    expect(policy.autoApproval).toEqual({ inputs: storedAutoApproval.inputs, rules: storedAutoApproval.rules });
  });

  test("creates a policy without rules when none are sent", async () => {
    const { service, deps } = buildService();

    const policy = await create(service);

    expect(deps.autoApprovalService.validateConfig).not.toHaveBeenCalled();
    expect(deps.autoApprovalService.replaceConfig).not.toHaveBeenCalled();
    expect(policy.autoApproval).toEqual({ inputs: [], rules: [] });
  });

  test("writes nothing when the rules are refused", async () => {
    const { service, deps } = buildService();
    deps.autoApprovalService.validateConfig.mockRejectedValueOnce(
      new BadRequestError({ message: "can't be used for auto-approval on this type of policy" })
    );

    await expect(create(service, { autoApproval: autoApprovalConfig })).rejects.toThrow(
      "can't be used for auto-approval on this type of policy"
    );
    expect(deps.approvalPolicyDAL.transaction).not.toHaveBeenCalled();
    expect(deps.autoApprovalService.replaceConfig).not.toHaveBeenCalled();
  });

  test("replaces the rules on update after locking the policy", async () => {
    const { service, deps } = buildService({ permission: allowEdit });

    await update(service, { autoApproval: autoApprovalConfig });

    expect(deps.autoApprovalService.validateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        policyType: ApprovalPolicyType.SecretChange,
        availability: SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY
      })
    );
    expect(deps.approvalPolicyDAL.findByIdForUpdate).toHaveBeenCalledWith("policy-1", TX);
    expect(deps.autoApprovalService.replaceConfig).toHaveBeenCalledWith("policy-1", autoApprovalConfig, TX);
    expect(deps.autoApprovalService.findByPolicyIds).toHaveBeenCalledWith(["policy-1"], TX);
  });

  test("keeps the stored rules when an update leaves them out", async () => {
    const { service, deps } = buildService({
      permission: allowEdit,
      storedAutoApproval: new Map([["policy-1", storedAutoApproval]])
    });

    const policy = await update(service);

    expect(deps.autoApprovalService.replaceConfig).not.toHaveBeenCalled();
    expect(policy.autoApproval?.rules).toHaveLength(1);
  });

  test("clears the rules when an update sends empty lists", async () => {
    const { service, deps } = buildService({ permission: allowEdit });

    await update(service, { autoApproval: { inputs: [], rules: [] } });

    expect(deps.autoApprovalService.replaceConfig).toHaveBeenCalledWith("policy-1", { inputs: [], rules: [] }, TX);
  });

  test("returns each listed policy's rules from one lookup", async () => {
    const { service, deps } = buildService({
      permission: allowRead,
      rows: [buildRow({ id: "policy-1" }), buildRow({ id: "policy-2", createdAt: new Date("2026-02-01") })],
      storedAutoApproval: new Map([["policy-2", storedAutoApproval]])
    });

    const policies = await service.getSecretApprovalPolicyByProjectId({ ...ctx, projectId: PROJECT_ID });

    expect(deps.autoApprovalService.findByPolicyIds).toHaveBeenCalledTimes(1);
    expect(policies.map((policy) => policy.autoApproval?.rules.length)).toEqual([0, 1]);
  });

  test("tells the board only whether the folder's policy has rules, not what they are", async () => {
    const { service } = buildService({
      permission: denyAll,
      storedAutoApproval: new Map([["policy-1", storedAutoApproval]])
    });

    const policy = await service.getSecretApprovalPolicyBoard({
      ...ctx,
      projectId: PROJECT_ID,
      environment: "dev",
      secretPath: "/"
    });

    expect(policy?.hasAutoApproval).toBe(true);
    expect(policy).not.toHaveProperty("autoApproval");
  });

  test("reports no rules on the board for a policy without any", async () => {
    const { service } = buildService({ permission: allowRead });

    const policy = await service.getSecretApprovalPolicyBoard({
      ...ctx,
      projectId: PROJECT_ID,
      environment: "dev",
      secretPath: "/"
    });

    expect(policy?.hasAutoApproval).toBe(false);
  });

  test("leaves the rules off the folder lookup used on secret writes", async () => {
    const { service, deps } = buildService({ permission: allowRead });

    const policy = await service.getSecretApprovalPolicyOfFolder({
      ...ctx,
      projectId: PROJECT_ID,
      environment: "dev",
      secretPath: "/"
    });

    expect(policy?.autoApproval).toBeUndefined();
    expect(deps.autoApprovalService.findByPolicyIds).not.toHaveBeenCalled();
  });
});

describe("secretChangePolicy auto-approval catalog and options", () => {
  const listOptions = (service: TService) =>
    service.listAutoApprovalOptions({
      ...ctx,
      projectId: PROJECT_ID,
      connectionId: "connection-1",
      subject: "submitted-ticket",
      constraint: "status",
      siblings: {},
      selected: []
    });

  test("lists the catalog for someone who can read secret approval policies, limited to what secrets management allows", async () => {
    const { service, deps } = buildService({ permission: allowRead });

    await service.getAutoApprovalCatalog({ ...ctx, projectId: PROJECT_ID });

    expect(deps.autoApprovalService.getCatalog).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      actor: ctx.actor,
      policyType: ApprovalPolicyType.SecretChange,
      availability: SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY
    });
  });

  test("refuses the catalog to someone who can't read secret approval policies", async () => {
    const { service, deps } = buildService({ permission: denyAll });

    await expect(service.getAutoApprovalCatalog({ ...ctx, projectId: PROJECT_ID })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    expect(deps.autoApprovalService.getCatalog).not.toHaveBeenCalled();
  });

  test.each([
    ["create", allowCreate],
    ["edit", allowEdit]
  ])("lists condition values for someone who can %s secret approval policies", async (_, permission) => {
    const { service, deps } = buildService({ permission });

    await expect(listOptions(service)).resolves.toEqual({ options: [{ value: "Done", label: "Done" }] });
    expect(deps.autoApprovalService.listOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        connectionId: "connection-1",
        constraint: "status",
        policyType: ApprovalPolicyType.SecretChange,
        availability: SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY
      })
    );
  });

  test("refuses condition values to someone who can only read secret approval policies", async () => {
    const { service, deps } = buildService({ permission: allowRead });

    await expect(listOptions(service)).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(deps.autoApprovalService.listOptions).not.toHaveBeenCalled();
  });
});
