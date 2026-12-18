import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  ApprovalPolicyType,
  ApprovalsModule,
  ApproverType,
  EnforcementLevel,
  TApprovalsDeps
} from "@app/domains/platform/approvals/ce/module";

import { secretChangePolicyDALFactory } from "./secret-change-policy-dal";
import { toSecretChangePolicy } from "./secret-change-policy-fns";

// Secret change policies are written through the Approvals module and read back through this DAL, so the shape the
// secret approval API returns depends on both agreeing on the rows.
describe("secretChangePolicyDAL on Postgres, reading policies the Approvals module wrote", () => {
  const h = setupIntegration();

  const setup = async () => {
    const tenant = await h.newTenant();
    const [approverA, approverB, groupMember, bypasser] = await Promise.all([
      h.factories.user(),
      h.factories.user(),
      h.factories.user(),
      h.factories.user()
    ]);
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: tenant.org.id, name: "Reviewers", slug: `reviewers-${tenant.org.id}` })
      .returning("*");
    await h.db(TableName.UserGroupMembership).insert({ userId: groupMember.id, groupId: group.id });
    // Policy writes reach none of the module's other dependencies.
    const approvals = new ApprovalsModule({ db: h.db } as TApprovalsDeps);
    const policiesWithin = <T>(
      work: (policies: ReturnType<typeof approvals.approvalPolicyService.within>) => Promise<T>
    ) => h.db.transaction((tx) => work(approvals.approvalPolicyService.within(sealKnexTransaction(tx))));
    const env = (slug: string) => tenant.environments.find((environment) => environment.slug === slug)!;
    return {
      tenant,
      approverA,
      approverB,
      groupMember,
      bypasser,
      group,
      env,
      policiesWithin,
      dal: secretChangePolicyDALFactory(h.db)
    };
  };

  const createPolicy = (
    ctx: Awaited<ReturnType<typeof setup>>,
    { type = ApprovalPolicyType.SecretChange, secretPath = "/app", envSlugs = ["dev", "prod"] } = {}
  ) =>
    ctx.policiesWithin(async (policies) => {
      const policy = await policies.createScopePolicy({
        projectId: ctx.tenant.project.id,
        organizationId: ctx.tenant.org.id,
        type,
        name: `policy-${type}`,
        conditions: [],
        constraints: { allowedSelfApprovals: false, enforceOnSecretImports: true },
        enforcementLevel: EnforcementLevel.Soft,
        steps: [
          {
            name: null,
            requiredApprovals: 2,
            notifyApprovers: false,
            approvers: [
              { type: ApproverType.User, id: ctx.approverA.id },
              { type: ApproverType.User, id: ctx.approverB.id },
              { type: ApproverType.Group, id: ctx.group.id }
            ]
          }
        ],
        bypassers: [{ type: ApproverType.User, id: ctx.bypasser.id }],
        scopeType: null,
        scopeId: null
      });
      await policies.addSecretEnvironments(
        policy.id,
        envSlugs.map((slug) => ({ envId: ctx.env(slug).id, secretPath }))
      );
      return policy;
    });

  test("should read the policy in the shape the secret approval API returns", async () => {
    // Setup
    const ctx = await setup();
    const policy = await createPolicy(ctx);

    // Action
    const [row] = await ctx.dal.findSecretChangePolicies({ policyId: policy.id });
    const read = toSecretChangePolicy(row);

    // Assert
    expect(read).toMatchObject({
      id: policy.id,
      projectId: ctx.tenant.project.id,
      enforcementLevel: EnforcementLevel.Soft,
      secretPath: "/app",
      approvals: 2,
      allowedSelfApprovals: false,
      enforceOnSecretImports: true
    });
    expect(read.environments.map((environment) => environment.slug)).toEqual(["dev", "prod"]);
    expect(read.approvers).toEqual(
      expect.arrayContaining([
        { type: ApproverType.User, id: ctx.approverA.id, username: ctx.approverA.username },
        { type: ApproverType.User, id: ctx.approverB.id, username: ctx.approverB.username },
        { type: ApproverType.Group, id: ctx.group.id }
      ])
    );
    expect(read.approvers).toHaveLength(3);
    expect(read.userApprovers.map(({ userId }) => userId).sort()).toEqual(
      [ctx.approverA.id, ctx.approverB.id, ctx.groupMember.id].sort()
    );
    expect(read.bypassers).toEqual([{ type: ApproverType.User, id: ctx.bypasser.id, username: ctx.bypasser.username }]);
  });

  test("should read the approvers, count and constraints a later change saved", async () => {
    // Setup
    const ctx = await setup();
    const policy = await createPolicy(ctx);

    // Action
    await ctx.policiesWithin(async (policies) => {
      await policies.lockForUpdate(policy.id);
      await policies.changePolicy(policy.id, {
        constraints: { allowedSelfApprovals: false, enforceOnSecretImports: false },
        steps: [
          {
            name: null,
            requiredApprovals: 1,
            notifyApprovers: false,
            approvers: [{ type: ApproverType.User, id: ctx.approverB.id }]
          }
        ],
        bypassers: []
      });
    });
    const [row] = await ctx.dal.findSecretChangePolicies({ policyId: policy.id });
    const read = toSecretChangePolicy(row);

    // Assert
    expect([read.approvals, read.allowedSelfApprovals, read.enforceOnSecretImports]).toEqual([1, false, false]);
    expect(read.approvers).toEqual([
      { type: ApproverType.User, id: ctx.approverB.id, username: ctx.approverB.username }
    ]);
    expect(read.bypassers).toEqual([]);
  });

  test("should find the secret change policy governing an environment and path, comparing canonical paths", async () => {
    // Setup
    const ctx = await setup();
    const policy = await createPolicy(ctx, { secretPath: "app/" });
    await createPolicy(ctx, { type: ApprovalPolicyType.SecretAccess, secretPath: "/other", envSlugs: ["staging"] });

    // Action
    const found = await ctx.dal.findSecretChangePolicyByEnvIdsAndSecretPath({
      envIds: [ctx.env("prod").id],
      secretPath: "/app"
    });
    const excluded = await ctx.dal.findSecretChangePolicyByEnvIdsAndSecretPath({
      envIds: [ctx.env("prod").id],
      secretPath: "/app",
      excludePolicyId: policy.id
    });
    const otherPath = await ctx.dal.findSecretChangePolicyByEnvIdsAndSecretPath({
      envIds: [ctx.env("dev").id],
      secretPath: "/app/nested"
    });
    const secretAccessOnly = await ctx.dal.findSecretChangePolicyByEnvIdsAndSecretPath({
      envIds: [ctx.env("staging").id],
      secretPath: "/other"
    });

    // Assert
    expect(found?.id).toBe(policy.id);
    expect([excluded, otherPath, secretAccessOnly]).toEqual([undefined, undefined, undefined]);
  });

  test("should refuse an approver list that can never collect the required approvals", async () => {
    // Setup
    const ctx = await setup();
    const create = (approvers: { type: ApproverType; id: string }[]) =>
      ctx.policiesWithin((policies) =>
        policies.createScopePolicy({
          projectId: ctx.tenant.project.id,
          organizationId: ctx.tenant.org.id,
          type: ApprovalPolicyType.SecretChange,
          name: "incomplete",
          conditions: [],
          constraints: { allowedSelfApprovals: true },
          steps: [{ name: null, requiredApprovals: 2, notifyApprovers: false, approvers }],
          scopeType: null,
          scopeId: null
        })
      );

    // Action
    const duplicated = create([
      { type: ApproverType.User, id: ctx.approverA.id },
      { type: ApproverType.User, id: ctx.approverA.id }
    ]);

    // Assert
    await expect(duplicated).rejects.toThrow(
      "Step 1 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals."
    );
  });
});
