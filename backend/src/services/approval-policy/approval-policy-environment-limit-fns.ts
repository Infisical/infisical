import { TApprovalPolicyTransaction } from "@app/domains/platform/approvals/ce/module";
import { ResourceLimit, TResourceLimits } from "@app/lib/resource-limits";

// Only environments the policy is joining are counted. Moving a policy between environments would otherwise grow the
// destination past the cap, while counting environments it already covers would lock edits on one already over it.
export const assertApprovalPolicyEnvironmentCapacity = async ({
  approvalPolicies,
  resourceLimits,
  envs,
  currentEnvIds = [],
  describe
}: {
  // Joined to the caller's transaction, so the count sees what it already wrote.
  approvalPolicies: Pick<TApprovalPolicyTransaction, "countPoliciesByEnvIds">;
  resourceLimits: TResourceLimits;
  envs: { id: string; slug: string }[];
  currentEnvIds?: string[];
  describe: (envSlug: string, max: number) => string;
}) => {
  if (resourceLimits.max(ResourceLimit.ApprovalPoliciesPerEnvironment) === null) return;

  const current = new Set(currentEnvIds);
  const joiningEnvs = envs.filter((env) => !current.has(env.id));
  if (!joiningEnvs.length) return;

  const policiesByEnv = await approvalPolicies.countPoliciesByEnvIds(joiningEnvs.map((env) => env.id));
  joiningEnvs.forEach((env) =>
    resourceLimits.assertWithin({
      limit: ResourceLimit.ApprovalPoliciesPerEnvironment,
      used: policiesByEnv[env.id] ?? 0,
      describe: (max) => describe(env.slug, max)
    })
  );
};
