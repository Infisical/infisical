import { randomUUID } from "node:crypto";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalPolicyScope, ApprovalPolicyType, ApprovalRequestStatus, EnforcementLevel } from "../../models/enums";
import { approvalUser } from "../../testing/approval-actor-fixture";
import { groupApprover, step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { fakeApprovalScope, FakeApprovalType } from "../../testing/fake-approval-type";
import { TApprovalPolicyRules } from "../dependencies";
import { TCreatePolicyInput } from "./service";

const createInput = (projectId: string, overrides: Partial<TCreatePolicyInput> = {}): TCreatePolicyInput => ({
  scope: ApprovalPolicyScope.Project,
  scopeId: projectId,
  name: "Production access",
  conditions: [],
  constraints: {},
  steps: [{ requiredApprovals: 1, approvers: [userApprover(randomUUID())] }],
  ...overrides
});

const folderScopedType = (projectId: string) => {
  const type = new FakeApprovalType();
  type.policy.onePerScope = true;
  type.scopes = [fakeApprovalScope(ApprovalPolicyScope.PamFolder, projectId)];
  return type;
};

describe("ApprovalPolicyService.create", () => {
  test("should refuse soft enforcement for a type without break-glass", async () => {
    // Setup
    const h = buildApprovals();
    const projectId = randomUUID();
    const actor = approvalUser({ orgId: randomUUID() });

    // Action
    const created = h.policies.create(
      ApprovalPolicyType.PamAccess,
      createInput(projectId, { enforcementLevel: EnforcementLevel.Soft }),
      actor
    );

    // Assert
    await expect(created).rejects.toThrow(
      new RuleViolationError({ message: "Bypassing approval is not supported for pam-access policies" })
    );
    expect(await h.stores.approvalPolicyStore.listByScope({ type: ApprovalPolicyType.PamAccess, projectId })).toEqual(
      []
    );
  });

  test("should refuse bypassers for a type without break-glass", async () => {
    // Setup
    const h = buildApprovals();
    const projectId = randomUUID();
    const actor = approvalUser({ orgId: randomUUID() });

    // Action
    const created = h.policies.create(
      ApprovalPolicyType.PamAccess,
      createInput(projectId, { bypassers: [userApprover(actor.id)] }),
      actor
    );

    // Assert
    await expect(created).rejects.toThrow("Bypassing approval is not supported for pam-access policies");
  });

  test("should store bypassers for a type with break-glass", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.features.breakGlass = { isEligible: async () => true };
    const h = buildApprovals({ types: [type] });
    const projectId = randomUUID();
    const actor = approvalUser({ orgId: randomUUID() });
    h.directory.projectMembers.add(actor.id);

    // Action
    const { policy } = await h.policies.create(
      ApprovalPolicyType.PamAccess,
      createInput(projectId, {
        enforcementLevel: EnforcementLevel.Soft,
        steps: [step([userApprover(actor.id)])],
        bypassers: [userApprover(actor.id)]
      }),
      actor
    );

    // Assert
    const stored = await h.stores.approvalPolicyStore.findById(policy.id);
    expect(stored?.bypassers).toEqual([userApprover(actor.id)]);
    expect(stored?.enforcementLevel).toBe(EnforcementLevel.Soft);
  });

  test("should refuse a project-wide policy naming a user outside the project", async () => {
    // Setup
    const h = buildApprovals({ types: [new FakeApprovalType()] });
    const outsiderId = randomUUID();

    // Action
    const created = h.policies.create(
      ApprovalPolicyType.PamAccess,
      createInput(randomUUID(), { steps: [step([userApprover(outsiderId)])] }),
      approvalUser({ orgId: randomUUID() })
    );

    // Assert
    await expect(created).rejects.toThrow(`Some users are not members of the project: ${outsiderId}`);
  });

  test("should refuse a project-wide policy to someone who isn't a project admin", async () => {
    // Setup
    const h = buildApprovals({ types: [new FakeApprovalType()] });
    h.projectPermissions.removeAdmin();

    // Action
    const created = h.policies.create(
      ApprovalPolicyType.PamAccess,
      createInput(randomUUID()),
      approvalUser({ orgId: randomUUID() })
    );

    // Assert
    await expect(created).rejects.toThrow("User has insufficient privileges");
  });

  test.each([
    ["the type's own words", "Approvers must be members of the folder"],
    ["the approver's ID when the type has none", undefined]
  ])("should refuse an approver without the type's access, with %s", async (_label, description) => {
    // Setup
    const projectId = randomUUID();
    const type = folderScopedType(projectId);
    type.approvers.filterActiveApprovers = async () => [];
    type.approvers.describeIneligible = () => description;
    const h = buildApprovals({ types: [type] });
    const approverId = randomUUID();
    const input = createInput(projectId, {
      scope: ApprovalPolicyScope.PamFolder,
      scopeId: randomUUID(),
      steps: [step([userApprover(approverId)])]
    });

    // Action
    const created = h.policies.create(ApprovalPolicyType.PamAccess, input, approvalUser({ orgId: randomUUID() }));

    // Assert
    await expect(created).rejects.toThrow(
      description ?? `These approvers don't have the access this policy needs: ${approverId}`
    );
    expect(await h.stores.approvalPolicyStore.listByScope({ type: type.type, projectId })).toEqual([]);
  });

  test("should refuse a second policy on a scope its type allows one policy for", async () => {
    // Setup
    const projectId = randomUUID();
    const h = buildApprovals({ types: [folderScopedType(projectId)] });
    const actor = approvalUser({ orgId: randomUUID() });
    const input = createInput(projectId, { scope: ApprovalPolicyScope.PamFolder, scopeId: randomUUID() });
    await h.policies.create(ApprovalPolicyType.PamAccess, input, actor);

    // Action
    const second = h.policies.create(ApprovalPolicyType.PamAccess, { ...input, name: "Another" }, actor);

    // Assert
    await expect(second).rejects.toThrow(
      new RuleViolationError({
        message:
          "An approval policy named 'Production access' already governs this scope. Update it instead of creating another."
      })
    );
    const stored = await h.stores.approvalPolicyStore.listByScope({ type: ApprovalPolicyType.PamAccess, projectId });
    expect(stored.map((policy) => policy.name)).toEqual(["Production access"]);
  });

  test("should tell a second policy on a single-policy scope so before checking the type's policy limit", async () => {
    // Setup
    const projectId = randomUUID();
    const type = folderScopedType(projectId);
    const h = buildApprovals({ types: [type] });
    const actor = approvalUser({ orgId: randomUUID() });
    const input = createInput(projectId, { scope: ApprovalPolicyScope.PamFolder, scopeId: randomUUID() });
    await h.policies.create(ApprovalPolicyType.PamAccess, input, actor);
    const assertWithinLimit = vi.fn<NonNullable<TApprovalPolicyRules["assertWithinLimit"]>>(async () => {
      throw new RuleViolationError({ message: "At the cap" });
    });
    type.policy.assertWithinLimit = assertWithinLimit;

    // Action
    const second = h.policies.create(ApprovalPolicyType.PamAccess, { ...input, name: "Another" }, actor);

    // Assert
    await expect(second).rejects.toThrow("already governs this scope");
    expect(assertWithinLimit).not.toHaveBeenCalled();
  });

  test("should refuse a policy the type's policy limit refuses, saving nothing", async () => {
    // Setup
    const projectId = randomUUID();
    const type = new FakeApprovalType();
    const assertWithinLimit = vi.fn<NonNullable<TApprovalPolicyRules["assertWithinLimit"]>>(async () => {
      throw new RuleViolationError({ message: "At the cap" });
    });
    type.policy.assertWithinLimit = assertWithinLimit;
    const h = buildApprovals({ types: [type] });
    const actor = approvalUser({ orgId: randomUUID() });

    // Action
    const created = h.policies.create(ApprovalPolicyType.PamAccess, createInput(projectId), actor);

    // Assert
    await expect(created).rejects.toThrow("At the cap");
    expect(assertWithinLimit.mock.calls[0][0].actor).toBe(actor);
    const stored = await h.stores.approvalPolicyStore.listByScope({ type: ApprovalPolicyType.PamAccess, projectId });
    expect(stored).toHaveLength(0);
  });

  test("should allow one policy on each scope of a single-policy type", async () => {
    // Setup
    const projectId = randomUUID();
    const h = buildApprovals({ types: [folderScopedType(projectId)] });
    const actor = approvalUser({ orgId: randomUUID() });
    const input = createInput(projectId, { scope: ApprovalPolicyScope.PamFolder, scopeId: randomUUID() });
    await h.policies.create(ApprovalPolicyType.PamAccess, input, actor);

    // Action
    await h.policies.create(ApprovalPolicyType.PamAccess, { ...input, scopeId: randomUUID() }, actor);

    // Assert
    const stored = await h.stores.approvalPolicyStore.listByScope({ type: ApprovalPolicyType.PamAccess, projectId });
    expect(stored).toHaveLength(2);
  });
});

describe("ApprovalPolicyService.getById", () => {
  test("should answer not found for a policy that does not exist", async () => {
    // Setup
    const h = buildApprovals({ types: [new FakeApprovalType()] });
    const policy = await h.seed.policy();
    const actor = approvalUser({ orgId: policy.organizationId });
    await h.stores.approvalPolicyStore.deleteById(policy.id);

    // Action
    const read = h.policies.getById(policy.id, actor, ApprovalPolicyType.PamAccess);

    // Assert
    await expect(read).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(read).rejects.toThrow("Policy not found");
  });
});

describe("ApprovalPolicyService.updateById", () => {
  test("should refuse a policy deleted after it was read", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    const actor = approvalUser({ orgId: policy.organizationId });
    type.approvers.filterActiveApprovers = async ({ approvers }) => {
      await h.stores.approvalPolicyStore.deleteById(policy.id);
      return approvers;
    };

    // Action
    const updated = h.policies.updateById(
      policy.id,
      { name: "Renamed", steps: [step([groupApprover(randomUUID())])] },
      actor,
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(updated).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(updated).rejects.toThrow("Policy not found");
    expect(await h.stores.approvalPolicyStore.findById(policy.id)).toBeNull();
  });

  test("should keep a change another writer saved between the read and the lock", async () => {
    // Setup
    const type = new FakeApprovalType();
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy();
    const actor = approvalUser({ orgId: policy.organizationId });
    type.approvers.filterActiveApprovers = async ({ approvers }) => {
      const concurrent = (await h.stores.approvalPolicyStore.findById(policy.id))!;
      concurrent.changeMaxRequestTtl("4h");
      await h.stores.approvalPolicyStore.save(concurrent);
      return approvers;
    };

    // Action
    await h.policies.updateById(
      policy.id,
      { name: "Renamed", steps: [step([groupApprover(randomUUID())])] },
      actor,
      ApprovalPolicyType.PamAccess
    );

    // Assert
    const stored = await h.stores.approvalPolicyStore.findById(policy.id);
    expect([stored?.name, stored?.maxRequestTtl]).toEqual(["Renamed", "4h"]);
  });

  test("should refuse a policy of another type", async () => {
    // Setup
    const h = buildApprovals({
      types: [new FakeApprovalType(), new FakeApprovalType(ApprovalPolicyType.CertRequest)]
    });
    const policy = await h.seed.policy();
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const updated = h.policies.updateById(policy.id, { name: "Renamed" }, actor, ApprovalPolicyType.CertRequest);

    // Assert
    await expect(updated).rejects.toThrow("Policy type mismatch: expected cert-request, got pam-access");
    expect((await h.stores.approvalPolicyStore.findById(policy.id))?.name).toBe("Production access");
  });
});

describe("ApprovalPolicyService.deleteById", () => {
  test("should cancel the policy's pending requests and leave decided ones alone", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy();
    const pending = await h.seed.request(policy);
    const decided = await h.seed.request(policy);
    await h.stores.approvalRequestStore.closePending({ ids: [decided.id] }, ApprovalRequestStatus.Expired);

    // Action
    await h.policies.deleteById(
      policy.id,
      approvalUser({ orgId: policy.organizationId }),
      ApprovalPolicyType.PamAccess
    );

    // Assert
    const [cancelled, expired] = await h.stores.approvalRequestStore.listByIds([pending.id, decided.id]);
    expect([cancelled.status, expired.status]).toEqual([
      ApprovalRequestStatus.Cancelled,
      ApprovalRequestStatus.Expired
    ]);
    expect(await h.stores.approvalPolicyStore.findById(policy.id)).toBeNull();
  });

  test("should emit a cancellation in the delete's transaction for each pending request", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy();
    const first = await h.seed.request(policy);
    const second = await h.seed.request(policy);

    // Action
    await h.policies.deleteById(
      policy.id,
      approvalUser({ orgId: policy.organizationId }),
      ApprovalPolicyType.PamAccess
    );

    // Assert
    expect(h.events.emittedInTransaction).toHaveLength(1);
    expect(
      h.events.emittedInTransaction[0].events.map((event) => [
        event.type,
        (event.data as { requestId: string }).requestId
      ])
    ).toEqual(
      expect.arrayContaining([
        ["approvals.request.cancelled", first.id],
        ["approvals.request.cancelled", second.id]
      ])
    );
  });

  test("should run the rejection routine once per cancelled request", async () => {
    // Setup
    const type = new FakeApprovalType();
    type.kind = "action";
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy({ steps: [step([userApprover(randomUUID())])] });
    const first = await h.seed.request(policy);
    const second = await h.seed.request(policy);

    // Action
    await h.policies.deleteById(
      policy.id,
      approvalUser({ orgId: policy.organizationId }),
      ApprovalPolicyType.PamAccess
    );

    // Assert
    expect(type.hooks("onRejected")).toEqual(
      expect.arrayContaining([
        { hook: "onRejected", requestId: first.id, status: ApprovalRequestStatus.Cancelled },
        { hook: "onRejected", requestId: second.id, status: ApprovalRequestStatus.Cancelled }
      ])
    );
    expect(type.hooks("onRejected")).toHaveLength(2);
  });
});

describe("ApprovalPolicyService secret environments", () => {
  test("should find a secret access policy by the environments and path it governs, until they are removed", async () => {
    // Setup
    const h = buildApprovals();
    const policy = await h.seed.policy({ type: ApprovalPolicyType.SecretAccess });
    const [envA, envB] = [randomUUID(), randomUUID()];
    await h.memory.transactionRunner.run(({ tx }) =>
      h.policies.within(tx).addSecretEnvironments(policy.id, [
        { envId: envA, secretPath: "/prod" },
        { envId: envB, secretPath: "/prod" }
      ])
    );

    // Action
    const found = await h.policies.findSecretAccessPolicyForPath({ envIds: [envB], secretPath: "/prod" });
    const counts = await h.memory.transactionRunner.run(({ tx }) =>
      h.policies.within(tx).countPoliciesByEnvIds([envA, envB])
    );
    const inEnvironment = await h.module.reads.listSecretEnvironments({ envId: envA, policyIds: [policy.id] });
    await h.memory.transactionRunner.run(({ tx }) => h.policies.within(tx).removeSecretEnvironments(policy.id));
    const afterRemoval = await h.memory.transactionRunner.run(({ tx }) =>
      h.policies.within(tx).findPolicyInEnvironment(envA)
    );

    // Assert
    expect(found).toEqual({ policyId: policy.id, policyName: policy.name, envId: envB });
    expect(counts).toEqual({ [envA]: 1, [envB]: 1 });
    expect(inEnvironment).toEqual([{ policyId: policy.id, envId: envA, secretPath: "/prod" }]);
    expect(afterRemoval).toBeNull();
  });
});

describe("ApprovalPolicyService.listPoliciesNamingApprover", () => {
  test("should list the project's policies of the type naming one of the users", async () => {
    // Setup
    const h = buildApprovals();
    const member = randomUUID();
    const named = await h.seed.policy({ type: ApprovalPolicyType.SecretAccess, steps: [step([userApprover(member)])] });
    await h.seed.policy({
      projectId: named.projectId,
      type: ApprovalPolicyType.SecretChange,
      steps: [step([userApprover(member)])]
    });

    // Action
    const policies = await h.policies.listPoliciesNamingApprover({
      projectId: named.projectId,
      type: ApprovalPolicyType.SecretAccess,
      userIds: [member]
    });

    // Assert
    expect(policies).toEqual([{ id: named.id, name: named.name }]);
  });
});

describe("ApprovalPolicyService step shortfall", () => {
  const shortfall =
    "Step 1 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals.";

  test("should refuse to create a policy whose step needs more approvals than it has approvers, saving nothing", async () => {
    // Setup
    const h = buildApprovals();
    const projectId = randomUUID();
    const actor = approvalUser({ orgId: randomUUID() });

    // Action
    const created = h.policies.create(
      ApprovalPolicyType.PamAccess,
      createInput(projectId, { steps: [{ requiredApprovals: 2, approvers: [userApprover(randomUUID())] }] }),
      actor
    );

    // Assert
    await expect(created).rejects.toThrow(new RuleViolationError({ message: shortfall }));
    expect(await h.stores.approvalPolicyStore.listByScope({ type: ApprovalPolicyType.PamAccess, projectId })).toEqual(
      []
    );
  });

  test("should refuse an update whose step needs more approvals than it has approvers, keeping the stored steps", async () => {
    // Setup
    const h = buildApprovals();
    const approverId = randomUUID();
    const policy = await h.seed.policy({ steps: [step([userApprover(approverId)])] });
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const updated = h.policies.updateById(
      policy.id,
      { steps: [{ requiredApprovals: 2, approvers: [userApprover(approverId)] }] },
      actor,
      ApprovalPolicyType.PamAccess
    );

    // Assert
    await expect(updated).rejects.toThrow(new RuleViolationError({ message: shortfall }));
    const stored = await h.stores.approvalPolicyStore.findById(policy.id);
    expect(stored?.steps.map((policyStep) => policyStep.requiredApprovals)).toEqual([1]);
  });
});

describe("ApprovalPolicyService.updateById constraints", () => {
  test("should store what the type's update rule makes of the stored and sent constraints", async () => {
    // Setup
    const type = new FakeApprovalType(ApprovalPolicyType.CertRequest);
    type.policy.mergeConstraints = (stored, update) => ({ ...(update as object), ...(stored as object) });
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy({ type: ApprovalPolicyType.CertRequest, constraints: { operation: "renewal" } });
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    await h.policies.updateById(policy.id, { constraints: {} }, actor, ApprovalPolicyType.CertRequest);

    // Assert
    expect((await h.stores.approvalPolicyStore.findById(policy.id))?.constraints).toEqual({ operation: "renewal" });
  });

  test("should refuse an update the type's update rule refuses, keeping the stored constraints", async () => {
    // Setup
    const type = new FakeApprovalType(ApprovalPolicyType.CertRequest);
    type.policy.mergeConstraints = () => {
      throw new RuleViolationError({ message: "constraints.operation can't be changed after a policy is created" });
    };
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy({ type: ApprovalPolicyType.CertRequest, constraints: { operation: "renewal" } });
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    const updated = h.policies.updateById(
      policy.id,
      { constraints: { operation: "issuance" } },
      actor,
      ApprovalPolicyType.CertRequest
    );

    // Assert
    await expect(updated).rejects.toThrow("constraints.operation can't be changed after a policy is created");
    expect((await h.stores.approvalPolicyStore.findById(policy.id))?.constraints).toEqual({ operation: "renewal" });
  });

  test("should replace the constraints of a type without its own update rule", async () => {
    // Setup
    const type = new FakeApprovalType(ApprovalPolicyType.CertRevocation);
    const h = buildApprovals({ types: [type] });
    const policy = await h.seed.policy({ type: ApprovalPolicyType.CertRevocation, constraints: { stale: true } });
    const actor = approvalUser({ orgId: policy.organizationId });

    // Action
    await h.policies.updateById(policy.id, { constraints: {} }, actor, ApprovalPolicyType.CertRevocation);

    // Assert
    expect((await h.stores.approvalPolicyStore.findById(policy.id))?.constraints).toEqual({});
  });
});
