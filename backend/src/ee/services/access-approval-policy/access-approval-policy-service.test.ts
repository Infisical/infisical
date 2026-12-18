import { describe, expect, test, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { Plan } from "@app/domains/platform/license/ce/module";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import { ActorType } from "@app/lib/auth/actor-types";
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
    delegatedApprovalService: { assertPlanAllowsPolicyEdit: vi.fn().mockResolvedValue(undefined) },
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
    approvalLifecycleService: { within: () => ({ deletePolicy }) }
  } as never);

  return {
    service,
    createScopePolicy,
    changePolicy,
    lockPendingRequests,
    resnapshotPendingSteps,
    deletePolicy,
    deletePrivileges
  };
};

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
      "Policy 'Prod access' is handled by a delegated approval system and has 2 pending request(s). Resolve or cancel them before updating the policy."
    );
    expect(changePolicy).not.toHaveBeenCalled();
  });
});

describe("secretAccessApprovalPolicyService.deleteAccessApprovalPolicy", () => {
  test("deletes the policy through Approvals and removes the revoked grants' privileges", async () => {
    const { service, deletePolicy, deletePrivileges } = createService();

    await service.deleteAccessApprovalPolicy({ actor, policyId: POLICY_ID });

    expect(deletePolicy).toHaveBeenCalledWith(POLICY_ID, { revokedByUserId: "admin" });
    expect(deletePrivileges).toHaveBeenCalledWith({ $in: { grantId: ["grant-1", "grant-2"] } }, TX);
  });
});
