import { describe, expect, test, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { Plan } from "@app/domains/platform/license/ce/module";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ConflictError } from "@app/lib/errors";
import { EnforcementLevel } from "@app/lib/types";
import {
  ApprovalPolicyType,
  ApproverType as PolicyApproverType,
  EnforcementLevel as PolicyEnforcementLevel
} from "@app/services/approval-policy/approval-policy-enums";

import { secretAccessApprovalPolicyServiceFactory } from "./access-approval-policy-service";
import { ApproverType, BypasserType } from "./access-approval-policy-types";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isCloud: false }) }));

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const POLICY_ID = "policy-1";
const TX = { executionPromise: Promise.resolve() };
const CREATED_AT = new Date("2026-12-01T00:00:00.000Z");

const actor = {
  principal: { type: ActorType.USER, id: "admin", authMethod: null },
  org: { id: ORG_ID }
} as unknown as TActorContext;

const storedPolicy = {
  id: POLICY_ID,
  name: "Prod access",
  projectId: PROJECT_ID,
  secretPath: "/app",
  approvals: 1,
  enforcementLevel: EnforcementLevel.Hard,
  allowedSelfApprovals: false,
  requestExpirationTime: null,
  maxTimePeriod: null,
  requireJustification: false,
  delegatedApproval: null,
  environments: [{ id: "env-1", slug: "dev" }],
  environment: { id: "env-1", slug: "dev" }
};

const createService = ({ policy = storedPolicy as unknown, pendingCount = 0 } = {}) => {
  const createScopePolicy = vi.fn().mockResolvedValue({
    id: POLICY_ID,
    name: "Prod access",
    enforcementLevel: PolicyEnforcementLevel.Hard,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT
  });
  const lockForShare = vi.fn();
  const lockForUpdate = vi.fn().mockResolvedValue(true);
  const changePolicy = vi.fn().mockResolvedValue(undefined);
  const lockPendingRequests = vi.fn().mockResolvedValue(pendingCount);
  const resnapshotPendingSteps = vi.fn().mockResolvedValue(undefined);
  const deletePolicy = vi.fn().mockResolvedValue([{ id: "grant-1" }, { id: "grant-2" }]);
  const deletePrivileges = vi.fn().mockResolvedValue([]);
  const validateConnection = vi.fn().mockResolvedValue(undefined);
  const createDelegatedPolicy = vi.fn().mockResolvedValue(undefined);
  const alertLifecycleService = new FakeAlertLifecycleService();

  const service = secretAccessApprovalPolicyServiceFactory({
    projectDAL: {
      findProjectBySlug: vi.fn().mockResolvedValue({ id: PROJECT_ID, orgId: ORG_ID }),
      findEffectiveProjectSubjectsMembership: vi.fn(
        async ({ userIds, groupIds }: { userIds: string[]; groupIds: string[] }) => ({
          effectiveUserIds: userIds,
          effectiveGroupIds: groupIds
        })
      )
    },
    secretsPermissionService: {
      getSecretsPermission: vi.fn().mockResolvedValue({
        permission: Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] })
      })
    },
    licenseService: { getPlan: vi.fn().mockResolvedValue(Plan.restore({ ...testFeatures(), secretApproval: true })) },
    projectEnvDAL: { find: vi.fn().mockResolvedValue([{ id: "env-1", slug: "dev" }]) },
    userDAL: { find: vi.fn().mockResolvedValue([]) },
    groupDAL: { find: vi.fn().mockResolvedValue([{ id: "group-1" }]) },
    secretAccessApprovalPolicyDAL: {
      transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(TX)),
      findSecretAccessPolicies: vi.fn().mockResolvedValue([policy])
    },
    additionalPrivilegeDAL: { delete: deletePrivileges },
    delegatedApprovalService: {
      assertPlanAllowsPolicyEdit: vi.fn().mockResolvedValue(undefined),
      validateConnection,
      within: () => ({ createPolicy: createDelegatedPolicy, updatePolicy: vi.fn(), deletePolicy: vi.fn() })
    },
    approvalPolicyService: {
      findSecretAccessPolicyForPath: vi.fn().mockResolvedValue(null),
      within: () => ({
        createScopePolicy,
        lockForShare,
        lockForUpdate,
        changePolicy,
        findSecretAccessPolicyForPath: vi.fn().mockResolvedValue(null),
        lockSecretEnvironments: vi.fn(),
        removeSecretEnvironments: vi.fn(),
        addSecretEnvironments: vi.fn(),
        countPoliciesByEnvIds: vi.fn().mockResolvedValue({})
      })
    },
    approvalRequestService: { within: () => ({ lockPendingRequests, resnapshotPendingSteps }) },
    approvalLifecycleService: { within: () => ({ deletePolicy }) },
    alertLifecycleService
  } as never);

  return {
    service,
    createScopePolicy,
    changePolicy,
    lockPendingRequests,
    resnapshotPendingSteps,
    deletePolicy,
    deletePrivileges,
    validateConnection,
    createDelegatedPolicy,
    alertLifecycleService
  };
};

const SERVICE_NOW_APPROVAL = { type: "servicenow", connectionId: "connection-1" };

describe("secretAccessApprovalPolicyService.createAccessApprovalPolicy", () => {
  test("creates the policy with its steps and bypassers through Approvals", async () => {
    const { service, createScopePolicy } = createService();

    const result = await service.createAccessApprovalPolicy({
      actor,
      name: "Prod access",
      projectSlug: "project",
      secretPath: "/app",
      environments: ["dev"],
      enforcementLevel: EnforcementLevel.Soft,
      approvals: 1,
      approvers: [
        { type: ApproverType.User, id: "user-1", sequence: 1 },
        { type: ApproverType.Group, id: "group-1", sequence: 2 }
      ],
      bypassers: [
        { type: BypasserType.User, id: "user-2" },
        { type: BypasserType.Group, id: "group-1" }
      ],
      requestExpirationTime: "1h"
    } as never);

    expect(createScopePolicy).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      organizationId: ORG_ID,
      type: ApprovalPolicyType.SecretAccess,
      name: "Prod access",
      enforcementLevel: PolicyEnforcementLevel.Soft,
      bypassForMachineIdentities: false,
      scopeType: null,
      scopeId: null,
      conditions: {},
      constraints: {
        allowedSelfApprovals: true,
        requestExpirationTime: "1h",
        maxTimePeriod: null,
        requireJustification: false
      },
      steps: [
        {
          name: null,
          requiredApprovals: 1,
          notifyApprovers: false,
          approvers: [{ type: PolicyApproverType.User, id: "user-1" }]
        },
        {
          name: null,
          requiredApprovals: 1,
          notifyApprovers: false,
          approvers: [{ type: PolicyApproverType.Group, id: "group-1" }]
        }
      ],
      bypassers: [
        { type: PolicyApproverType.User, id: "user-2" },
        { type: PolicyApproverType.Group, id: "group-1" }
      ]
    });
    expect(result).toMatchObject({ id: POLICY_ID, createdAt: CREATED_AT, enforcementLevel: "hard" });
  });
  test("should create a delegated policy with no steps, no bypassers and self approval off by default", async () => {
    const { service, createScopePolicy, validateConnection, createDelegatedPolicy } = createService();

    const result = await service.createAccessApprovalPolicy({
      actor,
      name: "Prod access",
      projectSlug: "project",
      secretPath: "/app",
      environments: ["dev"],
      enforcementLevel: EnforcementLevel.Hard,
      approvers: [],
      delegatedApproval: SERVICE_NOW_APPROVAL
    } as never);

    expect(validateConnection).toHaveBeenCalledWith({ ...SERVICE_NOW_APPROVAL, projectId: PROJECT_ID }, actor);
    expect(createScopePolicy.mock.calls[0][0]).toMatchObject({
      steps: [],
      bypassers: [],
      constraints: { allowedSelfApprovals: false }
    });
    expect(createDelegatedPolicy).toHaveBeenCalledWith({ policyId: POLICY_ID, ...SERVICE_NOW_APPROVAL });
    expect(result).toMatchObject({ allowedSelfApprovals: false, delegatedApproval: SERVICE_NOW_APPROVAL });
  });

  test.each([
    [
      "approvers",
      { approvers: [{ type: ApproverType.User, id: "user-1" }] },
      "Policies handled by a delegated approval system cannot have approvers"
    ],
    [
      "self approval",
      { allowedSelfApprovals: true },
      "Policies handled by a delegated approval system cannot allow self approvals"
    ]
  ])("should refuse a delegated policy with %s before writing anything", async (_, overrides, message) => {
    const { service, createScopePolicy, createDelegatedPolicy } = createService();

    await expect(
      service.createAccessApprovalPolicy({
        actor,
        name: "Prod access",
        projectSlug: "project",
        secretPath: "/app",
        environments: ["dev"],
        enforcementLevel: EnforcementLevel.Hard,
        approvers: [],
        delegatedApproval: SERVICE_NOW_APPROVAL,
        ...overrides
      } as never)
    ).rejects.toThrow(message);
    expect(createScopePolicy).not.toHaveBeenCalled();
    expect(createDelegatedPolicy).not.toHaveBeenCalled();
  });

  test("should refuse a policy reviewed in Infisical without approvers", async () => {
    const { service, createScopePolicy } = createService();

    await expect(
      service.createAccessApprovalPolicy({
        actor,
        name: "Prod access",
        projectSlug: "project",
        secretPath: "/app",
        environments: ["dev"],
        enforcementLevel: EnforcementLevel.Hard,
        approvers: []
      } as never)
    ).rejects.toThrow(new BadRequestError({ message: "At least one approver should be provided" }));
    expect(createScopePolicy).not.toHaveBeenCalled();
  });
});

describe("secretAccessApprovalPolicyService.updateAccessApprovalPolicy", () => {
  test("changes only the fields given and restarts pending requests when the scope moves", async () => {
    const { service, changePolicy, resnapshotPendingSteps } = createService();

    await service.updateAccessApprovalPolicy({
      actor,
      policyId: POLICY_ID,
      secretPath: "/other",
      approvers: [{ type: ApproverType.User, id: "user-1" }]
    } as never);

    expect(changePolicy).toHaveBeenCalledWith(POLICY_ID, {
      constraints: {
        allowedSelfApprovals: true,
        requestExpirationTime: null,
        maxTimePeriod: null,
        requireJustification: false
      },
      steps: [
        {
          name: null,
          requiredApprovals: 1,
          notifyApprovers: false,
          approvers: [{ type: PolicyApproverType.User, id: "user-1" }]
        }
      ],
      bypassers: []
    });
    expect(resnapshotPendingSteps).toHaveBeenCalledWith(POLICY_ID);
    expect(changePolicy.mock.invocationCallOrder[0]).toBeLessThan(resnapshotPendingSteps.mock.invocationCallOrder[0]);
  });

  test("refuses to update a delegated policy with pending requests", async () => {
    const { service, changePolicy } = createService({
      policy: { ...storedPolicy, delegatedApproval: { type: "servicenow", connectionId: "connection-1" } },
      pendingCount: 2
    });

    await expect(
      service.updateAccessApprovalPolicy({ actor, policyId: POLICY_ID, approvers: [], name: "Renamed" } as never)
    ).rejects.toThrow(
      new ConflictError({
        message:
          "Policy 'Prod access' is handled by a delegated approval system and has 2 pending request(s). Resolve or cancel them before updating the policy."
      })
    );
    expect(changePolicy).not.toHaveBeenCalled();
  });

  test("should refuse handing a policy with pending requests to a delegated approval system", async () => {
    const { service, changePolicy, createDelegatedPolicy } = createService({ pendingCount: 1 });

    await expect(
      service.updateAccessApprovalPolicy({
        actor,
        policyId: POLICY_ID,
        approvers: [],
        delegatedApproval: SERVICE_NOW_APPROVAL
      } as never)
    ).rejects.toBeInstanceOf(ConflictError);
    expect(changePolicy).not.toHaveBeenCalled();
    expect(createDelegatedPolicy).not.toHaveBeenCalled();
  });

  test("should update a policy reviewed in Infisical while it has pending requests", async () => {
    const { service, changePolicy } = createService({ pendingCount: 2 });

    await service.updateAccessApprovalPolicy({
      actor,
      policyId: POLICY_ID,
      name: "Renamed",
      approvers: [{ type: ApproverType.User, id: "user-1" }]
    } as never);

    expect(changePolicy).toHaveBeenCalledWith(POLICY_ID, expect.objectContaining({ name: "Renamed" }));
  });
});

describe("secretAccessApprovalPolicyService.deleteAccessApprovalPolicy", () => {
  test("deletes the policy through Approvals and removes the revoked grants' privileges and the policy's alerts", async () => {
    const { service, deletePolicy, deletePrivileges, alertLifecycleService } = createService();

    await service.deleteAccessApprovalPolicy({ actor, policyId: POLICY_ID });

    expect(deletePolicy).toHaveBeenCalledWith(POLICY_ID, { revokedByUserId: "admin" });
    expect(deletePrivileges).toHaveBeenCalledWith({ $in: { grantId: ["grant-1", "grant-2"] } }, TX);
    const [reap] = alertLifecycleService.deletedForDeletedResource;
    expect(reap).toMatchObject({ resourceType: "secret.access-policy", resourceId: POLICY_ID });
    expect(reap.transaction).not.toBeNull();
  });
});
