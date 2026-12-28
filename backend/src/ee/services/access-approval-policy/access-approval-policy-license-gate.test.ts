import { describe, expect, it, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { EnforcementLevel } from "@app/domains/platform/approvals/ce/module";
import { Plan } from "@app/domains/platform/license/ce/module";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";
import { ActorType } from "@app/lib/auth/actor-types";

import { secretAccessApprovalPolicyServiceFactory } from "./access-approval-policy-service";
import { ApproverType } from "./access-approval-policy-types";

const ORG_ID = "org-id";
const PROJECT_ID = "project-id";
const POLICY_ID = "policy-id";

const actor = {
  actor: {
    principal: { type: ActorType.USER, id: "actor-id", authMethod: null },
    org: { id: ORG_ID, rootOrgId: ORG_ID, parentOrgId: ORG_ID }
  } as unknown as TActorContext
};

const createService = (secretApproval: boolean) => {
  const getPlan = vi.fn().mockResolvedValue(Plan.restore({ ...testFeatures(), secretApproval }));

  const deps = {
    projectDAL: {
      findProjectBySlug: vi.fn().mockResolvedValue({ id: PROJECT_ID, orgId: ORG_ID })
    },
    secretsPermissionService: {
      // the gate runs after the authz check, so the permission has to allow the action
      getSecretsPermission: vi.fn().mockResolvedValue({
        permission: Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] })
      })
    },
    licenseService: { getPlan },
    secretAccessApprovalPolicyDAL: {
      findSecretAccessPolicies: vi.fn().mockResolvedValue([
        {
          id: POLICY_ID,
          projectId: PROJECT_ID,
          secretPath: "/",
          // zero approvals keeps the "approvals cannot be greater than approvers" check
          // from firing ahead of the gate with an empty approver list
          approvals: 0,
          environments: []
        }
      ])
    },
    projectEnvDAL: { find: vi.fn(), findOne: vi.fn() }
  };

  const service = secretAccessApprovalPolicyServiceFactory(
    deps as unknown as Parameters<typeof secretAccessApprovalPolicyServiceFactory>[0]
  );

  return { service, getPlan };
};

describe("access approval policy plan gate", () => {
  it("rejects policy creation without the secretApproval entitlement", async () => {
    const { service, getPlan } = createService(false);

    await expect(
      service.createAccessApprovalPolicy({
        ...actor,
        projectSlug: "project-slug",
        name: "policy",
        secretPath: "/",
        environment: "dev",
        approvals: 1,
        approvers: [{ type: ApproverType.User, id: "approver-id" }],
        enforcementLevel: EnforcementLevel.Hard,
        allowedSelfApprovals: true
      })
    ).rejects.toThrow("Upgrade plan to create access approval policy");

    expect(getPlan).toHaveBeenCalledWith(ORG_ID);
  });

  it("rejects policy updates without the secretApproval entitlement", async () => {
    const { service, getPlan } = createService(false);

    await expect(
      service.updateAccessApprovalPolicy({
        ...actor,
        policyId: POLICY_ID,
        approvers: [],
        allowedSelfApprovals: true
      })
    ).rejects.toThrow("Upgrade plan to update access approval policy");

    expect(getPlan).toHaveBeenCalledWith(ORG_ID);
  });
});
