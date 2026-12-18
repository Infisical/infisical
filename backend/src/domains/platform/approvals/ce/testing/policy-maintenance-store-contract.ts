import { ReadFrom } from "@app/domains/lib/data-access";

import { ApprovalPolicy } from "../models/approval-policy";
import { ApprovalPolicyScope, ApprovalPolicyType, ApproverType, EnforcementLevel } from "../models/enums";
import { PolicySecretEnvironment } from "../models/policy-secret-environment";
import { TApprovalPolicyStore, TPolicySecretEnvironmentStore } from "../services/dependencies";

export type TPolicyMaintenanceHarness = {
  policies: TApprovalPolicyStore;
  environments: TPolicySecretEnvironmentStore;
  // A project in a new org, with two environments.
  newProject: () => Promise<{ orgId: string; projectId: string; envIds: [string, string] }>;
  newUserId: () => Promise<string>;
};

const primary = { readFrom: ReadFrom.Primary };

const user = (id: string) => ({ type: ApproverType.User, id });

// What membership changes and secrets management policies do to a policy's approvers and environments, run on the
// Postgres and the in-memory stores.
export const describePolicyMaintenanceStoreContract = (
  name: string,
  setup: () => Promise<TPolicyMaintenanceHarness>
) => {
  describe(`${name} policy maintenance contract`, () => {
    const scenario = async () => {
      const harness = await setup();
      const project = await harness.newProject();
      const [approver, other] = [await harness.newUserId(), await harness.newUserId()];
      const createPolicy = (
        overrides: {
          type?: ApprovalPolicyType;
          name?: string;
          scopeType?: ApprovalPolicyScope | null;
          scopeId?: string | null;
          approvers?: string[];
          bypassers?: string[];
        } = {}
      ) =>
        harness.policies.create(
          ApprovalPolicy.create({
            projectId: project.projectId,
            organizationId: project.orgId,
            type: overrides.type ?? ApprovalPolicyType.SecretAccess,
            name: overrides.name ?? "Prod",
            conditions: {},
            constraints: {},
            steps: [
              {
                name: null,
                requiredApprovals: 1,
                notifyApprovers: false,
                approvers: (overrides.approvers ?? [approver, other]).map(user)
              }
            ],
            enforcementLevel: overrides.bypassers?.length ? EnforcementLevel.Soft : EnforcementLevel.Hard,
            bypassers: (overrides.bypassers ?? []).map(user),
            scopeType: overrides.scopeType ?? null,
            scopeId: overrides.scopeId ?? null
          })
        );
      const approversOf = async (policyId: string) =>
        (await harness.policies.findById(policyId, primary))?.steps.flatMap((step) => step.approvers) ?? [];
      const bypassersOf = async (policyId: string) =>
        (await harness.policies.findById(policyId, primary))?.bypassers ?? [];
      return { ...harness, project, approver, other, createPolicy, approversOf, bypassersOf };
    };

    test("should find a secret access policy governing the path in one of the environments, except the excluded one", async () => {
      // Setup
      const { environments, project, createPolicy } = await scenario();
      const [envA, envB] = project.envIds;
      const policy = await createPolicy();
      await environments.create([
        PolicySecretEnvironment.restore({ policyId: policy.id, envId: envA, secretPath: "/a" })
      ]);

      // Action
      const found = await environments.findSecretAccessPolicyForPath(
        { envIds: [envB, envA], secretPath: "/a" },
        primary
      );
      const excluded = await environments.findSecretAccessPolicyForPath(
        { envIds: [envA], secretPath: "/a", excludePolicyId: policy.id },
        primary
      );
      const otherPath = await environments.findSecretAccessPolicyForPath({ envIds: [envA], secretPath: "/b" }, primary);

      // Assert
      expect(found).toEqual({ policyId: policy.id, policyName: "Prod", envId: envA });
      expect(excluded).toBeNull();
      expect(otherPath).toBeNull();
    });

    test("should not take a secret change policy for a secret access one", async () => {
      // Setup
      const { environments, project, createPolicy } = await scenario();
      const policy = await createPolicy({ type: ApprovalPolicyType.SecretChange });
      await environments.create([
        PolicySecretEnvironment.restore({ policyId: policy.id, envId: project.envIds[0], secretPath: "/a" })
      ]);

      // Action
      const found = await environments.findSecretAccessPolicyForPath(
        { envIds: [project.envIds[0]], secretPath: "/a" },
        primary
      );

      // Assert
      expect(found).toBeNull();
      expect(await environments.findPolicyInEnvironment(project.envIds[0], primary)).toEqual({
        policyName: "Prod",
        policyType: ApprovalPolicyType.SecretChange
      });
      expect(await environments.findPolicyInEnvironment(project.envIds[1], primary)).toBeNull();
    });

    test("should count each policy once per environment, however many paths it governs there", async () => {
      // Setup
      const { environments, project, createPolicy } = await scenario();
      const [envA, envB] = project.envIds;
      const first = await createPolicy();
      const second = await createPolicy({ name: "Staging" });
      await environments.create([
        PolicySecretEnvironment.restore({ policyId: first.id, envId: envA, secretPath: "/a" }),
        PolicySecretEnvironment.restore({ policyId: first.id, envId: envA, secretPath: "/b" }),
        PolicySecretEnvironment.restore({ policyId: second.id, envId: envA, secretPath: "/a" })
      ]);

      // Action
      const counts = await environments.countPoliciesByEnvIds([envA, envB], primary);

      // Assert
      expect(counts).toEqual({ [envA]: 2 });
    });

    test("should list a policy's paths in an environment until they are deleted", async () => {
      // Setup
      const { environments, project, createPolicy } = await scenario();
      const [envA, envB] = project.envIds;
      const policy = await createPolicy();
      const other = await createPolicy({ name: "Staging" });
      await environments.create([
        PolicySecretEnvironment.restore({ policyId: policy.id, envId: envA, secretPath: "/a" }),
        PolicySecretEnvironment.restore({ policyId: policy.id, envId: envB, secretPath: "/a" }),
        PolicySecretEnvironment.restore({ policyId: other.id, envId: envA, secretPath: "/b" })
      ]);

      // Action
      const before = await environments.listInEnvironment({ envId: envA, policyIds: [policy.id] }, primary);
      await environments.deleteByPolicyId(policy.id);
      const after = await environments.listInEnvironment({ envId: envA, policyIds: [policy.id, other.id] }, primary);

      // Assert
      expect(before.map((row) => row.toJSON())).toEqual([{ policyId: policy.id, envId: envA, secretPath: "/a" }]);
      expect(after.map((row) => row.toJSON())).toEqual([{ policyId: other.id, envId: envA, secretPath: "/b" }]);
    });

    test("should take a user off the steps of the policies in the scope only", async () => {
      // Setup
      const { policies, approver, other, createPolicy, approversOf } = await scenario();
      const inScope = await createPolicy({ scopeType: ApprovalPolicyScope.PamFolder });
      const elsewhere = await createPolicy({ scopeType: ApprovalPolicyScope.Signer });

      // Action
      await policies.removeStepApprover({
        projectId: inScope.projectId,
        scopeType: ApprovalPolicyScope.PamFolder,
        userId: approver
      });

      // Assert
      expect(await approversOf(inScope.id)).toEqual([user(other)]);
      expect(await approversOf(elsewhere.id)).toHaveLength(2);
    });

    test("should remove nothing for a subject naming neither a user nor a group", async () => {
      // Setup
      const { policies, createPolicy, approversOf, bypassersOf, approver } = await scenario();
      const policy = await createPolicy({ bypassers: [approver] });

      // Action
      await policies.removeStepApprover({ projectId: policy.projectId });
      await policies.removeBypasser({ projectId: policy.projectId });

      // Assert
      expect(await approversOf(policy.id)).toHaveLength(2);
      expect(await bypassersOf(policy.id)).toHaveLength(1);
    });

    test("should take a user off the bypass lists of the project's policies", async () => {
      // Setup
      const { policies, approver, other, createPolicy, bypassersOf } = await scenario();
      const policy = await createPolicy({ bypassers: [approver, other] });

      // Action
      await policies.removeBypasser({ projectId: policy.projectId, userId: approver });

      // Assert
      expect(await bypassersOf(policy.id)).toEqual([user(other)]);
    });

    test("should take users off the steps of the projects' policies of the given scope types", async () => {
      // Setup
      const { policies, approver, other, createPolicy, approversOf } = await scenario();
      const signer = await createPolicy({ scopeType: ApprovalPolicyScope.Signer });
      const projectLevel = await createPolicy();

      // Action
      await policies.removeUserStepApprovers({
        projectIds: [signer.projectId],
        userIds: [approver],
        scopeTypes: [ApprovalPolicyScope.Signer]
      });

      // Assert
      expect(await approversOf(signer.id)).toEqual([user(other)]);
      expect(await approversOf(projectLevel.id)).toHaveLength(2);
    });

    test("should take users off the steps and bypass lists of the policies in an org's projects", async () => {
      // Setup
      const { policies, project, approver, other, createPolicy, approversOf, bypassersOf } = await scenario();
      const folder = await createPolicy({ scopeType: ApprovalPolicyScope.PamFolder, bypassers: [approver, other] });

      // Action
      await policies.removeUserStepApproversInOrgs({
        orgIds: [project.orgId],
        userIds: [approver],
        scopeTypes: [ApprovalPolicyScope.PamFolder]
      });
      await policies.removeUserBypassersInOrgs({
        orgIds: [project.orgId],
        userIds: [other],
        scopeTypes: [ApprovalPolicyScope.PamFolder]
      });

      // Assert
      expect(await approversOf(folder.id)).toEqual([user(other)]);
      expect(await bypassersOf(folder.id)).toEqual([user(approver)]);
    });

    test("should list the policies of a project or an org naming one of the users as an approver", async () => {
      // Setup
      const { policies, project, approver, other, createPolicy } = await scenario();
      const access = await createPolicy({ approvers: [approver] });
      await createPolicy({ type: ApprovalPolicyType.SecretChange, name: "Changes", approvers: [other] });

      // Action
      const inProject = await policies.listNamingApprover(
        { projectId: project.projectId, type: ApprovalPolicyType.SecretAccess, userIds: [approver, other] },
        primary
      );
      const inOrg = await policies.listNamingApprover(
        { organizationId: project.orgId, type: ApprovalPolicyType.SecretChange, userIds: [approver] },
        primary
      );
      const nobody = await policies.listNamingApprover({ projectId: project.projectId, userIds: [] }, primary);

      // Assert
      expect(inProject).toEqual([{ id: access.id, name: "Prod" }]);
      expect(inOrg).toEqual([]);
      expect(nobody).toEqual([]);
    });
  });
};
