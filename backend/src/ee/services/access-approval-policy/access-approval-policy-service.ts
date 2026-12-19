import { Knex } from "knex";

import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  assertDelegatedApprovalPolicyConstraints,
  TDelegatedApprovalPolicyInput
} from "@app/domains/platform/approvals/ce/module";
import { PlanFeature } from "@app/domains/platform/license/ce/module";
import { ProjectPermissionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { groupBy } from "@app/lib/fn";
import { getResourceLimits } from "@app/lib/resource-limits";
import { EnforcementLevel } from "@app/lib/types";
import {
  ApprovalPolicyType,
  ApproverType as PolicyApproverType,
  EnforcementLevel as PolicyEnforcementLevel
} from "@app/services/approval-policy/approval-policy-enums";
import { assertApprovalPolicyEnvironmentCapacity } from "@app/services/approval-policy/approval-policy-environment-limit-fns";

import { SECRET_ACCESS_POLICY_RESOURCE_TYPE } from "../access-approval-request/access-approval-request-events";
import { approvalPolicyMembershipVerifierFactory, buildSecretAccessPolicySteps } from "./access-approval-policy-fns";
import {
  ApproverType,
  BypasserType,
  TSecretAccessApprovalPolicyServiceFactoryDep,
  TCreateAccessApprovalPolicy,
  TDeleteAccessApprovalPolicy,
  TGetAccessApprovalPolicyByIdDTO,
  TGetAccessPolicyCountByEnvironmentDTO,
  TListAccessApprovalPoliciesDTO,
  TUpdateAccessApprovalPolicy
} from "./access-approval-policy-types";

export type TSecretAccessApprovalPolicyServiceFactory = ReturnType<typeof secretAccessApprovalPolicyServiceFactory>;

type TApproverInput = TCreateAccessApprovalPolicy["approvers"];
type TBypasserInput = NonNullable<TCreateAccessApprovalPolicy["bypassers"]>;
type TSequencedSubject = { id: string; sequence?: number };
type TPolicyStep = {
  requiredApprovals: number;
  approvers: { type: ApproverType; id: string }[];
};
type TPolicyReviewers = { steps: TPolicyStep[]; bypasserUserIds: string[]; groupBypassers: string[] };

// defined for delegated approvals
const NO_REVIEWERS: TPolicyReviewers = { steps: [], bypasserUserIds: [], groupBypassers: [] };

const isDelegatedApprovalChanged = (
  existing: TDelegatedApprovalPolicyInput | null,
  incoming: TDelegatedApprovalPolicyInput
) => existing?.type !== incoming.type || existing?.connectionId !== incoming.connectionId;

export const secretAccessApprovalPolicyServiceFactory = ({
  projectDAL,
  secretsPermissionService,
  projectEnvDAL,
  userDAL,
  groupDAL,
  secretAccessApprovalPolicyDAL,
  additionalPrivilegeDAL,
  delegatedApprovalService,
  licenseService,
  approvalPolicyService,
  approvalRequestService,
  approvalLifecycleService,
  alertLifecycleService
}: TSecretAccessApprovalPolicyServiceFactoryDep) => {
  const { verifyProjectSubjectsMembership } = approvalPolicyMembershipVerifierFactory({ projectDAL });

  const $splitApprovers = (approvers: TApproverInput) => ({
    groupApprovers: approvers.filter((approver) => approver.type === ApproverType.Group) as TSequencedSubject[],
    userApprovers: approvers.filter(
      (approver) => approver.type === ApproverType.User && approver.id
    ) as TSequencedSubject[],
    userApproverNames: approvers.filter((approver) => approver.type === ApproverType.User && approver.username) as {
      username: string;
      sequence?: number;
    }[]
  });

  const $resolveApprovers = async (
    approvers: TApproverInput,
    { projectId, orgId }: { projectId: string; orgId: string },
    tx?: Knex
  ) => {
    const { groupApprovers, userApprovers, userApproverNames } = $splitApprovers(approvers);

    let approverUserIds = userApprovers;
    if (userApproverNames.length) {
      const approverUsersInDB = await userDAL.find(
        {
          $in: {
            username: userApproverNames.map((el) => el.username)
          }
        },
        { tx }
      );
      const approverUsersInDBGroupByUsername = groupBy(approverUsersInDB, (i) => i.username);
      const invalidUsernames = userApproverNames.filter((el) => !approverUsersInDBGroupByUsername?.[el.username]?.[0]);

      if (invalidUsernames.length) {
        throw new BadRequestError({
          message: `Invalid approver user: ${invalidUsernames.map((i) => i.username).join(", ")}`
        });
      }

      approverUserIds = approverUserIds.concat(
        userApproverNames.map((el) => ({
          id: approverUsersInDBGroupByUsername[el.username]?.[0].id,
          sequence: el.sequence
        }))
      );
    }

    if (approverUserIds.length > 0 || groupApprovers.length > 0) {
      await verifyProjectSubjectsMembership({
        userIds: approverUserIds.map((au) => au.id),
        groupIds: groupApprovers.map((ga) => ga.id).filter(Boolean),
        orgId,
        projectId,
        tx
      });
    }

    return { approverUserIds, groupApprovers };
  };

  const $resolveBypassers = async (
    bypassers: TBypasserInput | undefined,
    { projectId, orgId }: { projectId: string; orgId: string },
    tx?: Knex
  ) => {
    let groupBypassers: string[] = [];
    let bypasserUserIds: string[] = [];

    if (bypassers && bypassers.length) {
      groupBypassers = [
        ...new Set(
          bypassers
            .filter((bypasser) => bypasser.type === BypasserType.Group)
            .map((bypasser) => bypasser.id) as string[]
        )
      ];

      const userBypassers = bypassers
        .filter((bypasser) => bypasser.type === BypasserType.User)
        .map((bypasser) => bypasser.id)
        .filter(Boolean) as string[];

      const userBypasserNames = bypassers
        .map((bypasser) => (bypasser.type === BypasserType.User ? bypasser.username : undefined))
        .filter(Boolean) as string[];

      bypasserUserIds = userBypassers;
      if (userBypasserNames.length) {
        const bypasserUsers = await userDAL.find(
          {
            $in: {
              username: userBypasserNames
            }
          },
          { tx }
        );

        const bypasserNamesFromDb = bypasserUsers.map((user) => user.username);
        const invalidUsernames = userBypasserNames.filter((username) => !bypasserNamesFromDb.includes(username));

        if (invalidUsernames.length) {
          throw new BadRequestError({
            message: `Invalid bypasser user: ${invalidUsernames.join(", ")}`
          });
        }

        bypasserUserIds = bypasserUserIds.concat(bypasserUsers.map((user) => user.id));
      }
      bypasserUserIds = [...new Set(bypasserUserIds)];

      if (groupBypassers.length > 0) {
        const orgGroups = await groupDAL.find(
          {
            $in: { id: groupBypassers },
            orgId
          },
          { tx }
        );

        if (orgGroups.length !== groupBypassers.length) {
          const foundGroupIdsInOrg = new Set(orgGroups.map((group) => group.id));
          const missingGroupIds = groupBypassers.filter((id) => !foundGroupIdsInOrg.has(id));
          throw new BadRequestError({
            message: `One or more specified bypasser groups are not part of the organization or do not exist. Invalid or non-member group IDs: ${missingGroupIds.join(", ")}`
          });
        }
      }

      if (bypasserUserIds.length) {
        await verifyProjectSubjectsMembership({
          userIds: bypasserUserIds,
          groupIds: [],
          orgId,
          projectId,
          tx
        });
      }
    }

    return { bypasserUserIds, groupBypassers };
  };

  const $buildSteps = ({
    approverUserIds,
    groupApprovers,
    approvalsRequired,
    approvals
  }: {
    approverUserIds: TSequencedSubject[];
    groupApprovers: TSequencedSubject[];
    approvalsRequired?: { numberOfApprovals: number; stepNumber: number }[];
    approvals?: number;
  }): TPolicyStep[] =>
    buildSecretAccessPolicySteps(
      [
        ...approverUserIds.map((el) => ({ type: ApproverType.User, id: el.id, sequence: el.sequence ?? 1 })),
        ...groupApprovers.map((el) => ({ type: ApproverType.Group, id: el.id, sequence: el.sequence ?? 1 }))
      ],
      approvalsRequired,
      approvals
    );

  const $toPolicyEnforcementLevel = (level: EnforcementLevel) =>
    level === EnforcementLevel.Soft ? PolicyEnforcementLevel.Soft : PolicyEnforcementLevel.Hard;

  const $toPolicySteps = (steps: TPolicyStep[]) =>
    steps.map((step) => ({
      name: null,
      requiredApprovals: step.requiredApprovals,
      notifyApprovers: false,
      approvers: step.approvers.map((approver) => ({
        type: approver.type === ApproverType.Group ? PolicyApproverType.Group : PolicyApproverType.User,
        id: approver.id
      }))
    }));

  const $toPolicyBypassers = ({ bypasserUserIds, groupBypassers }: TPolicyReviewers) => [
    ...bypasserUserIds.map((id) => ({ type: PolicyApproverType.User, id })),
    ...groupBypassers.map((id) => ({ type: PolicyApproverType.Group, id }))
  ];

  // A delegated policy hands review off entirely, so it carries no approver steps or bypassers of its own.
  const $resolveReviewers = async (
    {
      delegatedApproval,
      enforcementLevel,
      allowedSelfApprovals,
      approvers,
      bypassers,
      approvalsRequired,
      approvals
    }: {
      delegatedApproval: TDelegatedApprovalPolicyInput | null;
      enforcementLevel: string;
      allowedSelfApprovals: boolean;
      approvers: TApproverInput;
      bypassers: TBypasserInput | undefined;
      approvalsRequired?: { numberOfApprovals: number; stepNumber: number }[];
      approvals?: number;
    },
    scope: { projectId: string; orgId: string },
    tx?: Knex
  ): Promise<TPolicyReviewers> => {
    if (delegatedApproval) {
      assertDelegatedApprovalPolicyConstraints({ enforcementLevel, approvers, bypassers, allowedSelfApprovals });
      return NO_REVIEWERS;
    }

    if (!approvers.length) throw new BadRequestError({ message: "At least one approver should be provided" });
    const { approverUserIds, groupApprovers } = await $resolveApprovers(approvers, scope, tx);
    const { bypasserUserIds, groupBypassers } = await $resolveBypassers(bypassers, scope, tx);
    const steps = $buildSteps({ approverUserIds, groupApprovers, approvalsRequired, approvals });
    return { steps, bypasserUserIds, groupBypassers };
  };

  const $assertNoPendingRequests = async (policy: { id: string; name: string }, tx: Knex) => {
    const pendingCount = await approvalRequestService.within(sealKnexTransaction(tx)).lockPendingRequests(policy.id);
    if (!pendingCount) return;
    throw new ConflictError({
      message: `Policy '${policy.name}' is handled by a delegated approval system and has ${pendingCount} pending request(s). Resolve or cancel them before updating the policy.`
    });
  };

  const $getProjectPermission = async ({
    actor,
    projectId
  }: Pick<TUpdateAccessApprovalPolicy, "actor"> & { projectId: string }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    return permission;
  };

  const $findPolicyById = async (policyId: string, organizationId: string, message: string, tx?: Knex) => {
    const [policy] = await secretAccessApprovalPolicyDAL.findSecretAccessPolicies(
      {
        policyId,
        organizationId
      },
      tx
    );
    if (!policy) throw new NotFoundError({ message });
    return policy;
  };

  const $assertNoConflictingPolicy = async (
    {
      envs,
      secretPath,
      excludePolicyId
    }: { envs: { id: string; slug: string }[]; secretPath: string; excludePolicyId?: string },
    tx?: Knex
  ) => {
    if (!envs.length) return;

    // The policy service itself reads the replica; its within(tx) form reads the caller's transaction.
    const approvalPolicies = tx ? approvalPolicyService.within(sealKnexTransaction(tx)) : approvalPolicyService;
    const conflictingEnvId = (
      await approvalPolicies.findSecretAccessPolicyForPath({
        envIds: envs.map((env) => env.id),
        secretPath,
        excludePolicyId
      })
    )?.envId;
    if (!conflictingEnvId) return;

    const env = envs.find((candidate) => candidate.id === conflictingEnvId);
    throw new BadRequestError({
      message: env
        ? `A policy for secret path '${secretPath}' already exists in environment '${env.slug}'`
        : `A policy for secret path '${secretPath}' already exists`
    });
  };

  const $replacePolicyScope = async (
    { policyId, envs, secretPath }: { policyId: string; envs: { id: string; slug: string }[]; secretPath: string },
    tx: Knex
  ) => {
    const approvalPolicies = approvalPolicyService.within(sealKnexTransaction(tx));
    await approvalPolicies.lockSecretEnvironments(policyId);
    await $assertNoConflictingPolicy({ envs, secretPath, excludePolicyId: policyId }, tx);
    await approvalPolicies.removeSecretEnvironments(policyId);
    await approvalPolicies.addSecretEnvironments(
      policyId,
      envs.map((env) => ({ envId: env.id, secretPath }))
    );
    await approvalRequestService.within(sealKnexTransaction(tx)).resnapshotPendingSteps(policyId);
  };

  const $applyDelegatedApprovalChange = async (
    {
      policyId,
      existing,
      incoming
    }: {
      policyId: string;
      existing: TDelegatedApprovalPolicyInput | null;
      incoming: TDelegatedApprovalPolicyInput | null | undefined;
    },
    tx: Knex
  ) => {
    if (incoming === undefined) return;
    if (incoming === null) {
      if (existing) await delegatedApprovalService.within(sealKnexTransaction(tx)).deletePolicy(policyId);
      return;
    }
    if (!existing) {
      await delegatedApprovalService.within(sealKnexTransaction(tx)).createPolicy({ policyId, ...incoming });
      return;
    }
    if (isDelegatedApprovalChanged(existing, incoming)) {
      await delegatedApprovalService.within(sealKnexTransaction(tx)).updatePolicy({ policyId, ...incoming });
    }
  };

  const createAccessApprovalPolicy = async ({
    name,
    actor,
    secretPath,
    approvals,
    approvers,
    bypassers,
    projectSlug,
    environment,
    environments,
    enforcementLevel,
    allowedSelfApprovals: allowedSelfApprovalsInput,
    approvalsRequired,
    maxTimePeriod,
    requestExpirationTime,
    requireJustification,
    delegatedApproval
  }: TCreateAccessApprovalPolicy) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    const permission = await $getProjectPermission({
      actor,
      projectId: project.id
    });
    permission.assert({ action: ProjectPermissionActions.Create, subject: ProjectPermissionSub.SecretApproval });

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.SecretApproval)) {
      throw new BadRequestError({
        message:
          "Failed to create access approval policy due to plan restriction. Upgrade plan to create access approval policy."
      });
    }

    const allowedSelfApprovals = allowedSelfApprovalsInput ?? !delegatedApproval;

    const mergedEnvs = (environment ? [environment] : environments) || [];
    if (mergedEnvs.length === 0) {
      throw new BadRequestError({ message: "Must provide either environment or environments" });
    }
    const envs = await projectEnvDAL.find({ $in: { slug: mergedEnvs }, projectId: project.id });
    if (!envs.length || envs.length !== mergedEnvs.length) {
      const notFoundEnvs = mergedEnvs.filter((env) => !envs.find((el) => el.slug === env));
      throw new NotFoundError({ message: `One or more environments not found: ${notFoundEnvs.join(", ")}` });
    }

    const reviewers = await $resolveReviewers(
      {
        delegatedApproval: delegatedApproval ?? null,
        enforcementLevel,
        allowedSelfApprovals,
        approvers,
        bypassers,
        approvalsRequired,
        approvals
      },
      { projectId: project.id, orgId: project.orgId }
    );
    if (delegatedApproval) {
      await delegatedApprovalService.validateConnection({ ...delegatedApproval, projectId: project.id }, actor);
    }

    await $assertNoConflictingPolicy({ envs, secretPath });

    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);
    const policy = await secretAccessApprovalPolicyDAL.transaction(async (tx) => {
      const sealed = sealKnexTransaction(tx);
      await assertApprovalPolicyEnvironmentCapacity({
        approvalPolicies: approvalPolicyService.within(sealed),
        resourceLimits,
        envs,
        describe: (envSlug, max) =>
          `Environment '${envSlug}' already has the maximum of ${max} approval policies. Delete policies you no longer use before creating another.`
      });

      const doc = await approvalPolicyService.within(sealed).createScopePolicy({
        projectId: project.id,
        organizationId: project.orgId,
        type: ApprovalPolicyType.SecretAccess,
        name,
        enforcementLevel: $toPolicyEnforcementLevel(enforcementLevel),
        bypassForMachineIdentities: false,
        scopeType: null,
        scopeId: null,
        conditions: {},
        constraints: {
          allowedSelfApprovals,
          requestExpirationTime: requestExpirationTime ?? null,
          maxTimePeriod: maxTimePeriod ?? null,
          requireJustification: requireJustification ?? false
        },
        steps: $toPolicySteps(reviewers.steps),
        bypassers: $toPolicyBypassers(reviewers)
      });

      await approvalPolicyService.within(sealed).addSecretEnvironments(
        doc.id,
        envs.map((env) => ({ envId: env.id, secretPath }))
      );

      if (delegatedApproval) {
        await delegatedApprovalService.within(sealed).createPolicy({ policyId: doc.id, ...delegatedApproval });
      }

      return doc;
    });

    return {
      id: policy.id,
      name: policy.name,
      secretPath,
      approvals: reviewers.steps[0]?.requiredApprovals ?? 1,
      envId: envs[0].id,
      createdAt: policy.createdAt,
      updatedAt: policy.updatedAt,
      enforcementLevel: policy.enforcementLevel,
      deletedAt: null,
      allowedSelfApprovals,
      bypassForMachineIdentities: false,
      maxTimePeriod: maxTimePeriod ?? null,
      requestExpirationTime: requestExpirationTime ?? null,
      requireJustification: requireJustification ?? false,
      environment: envs[0],
      environments: envs,
      projectId: project.id,
      delegatedApproval: delegatedApproval ?? null
    };
  };

  const updateAccessApprovalPolicy = async ({
    policyId,
    approvers,
    bypassers,
    secretPath,
    name,
    actor,
    approvals,
    enforcementLevel,
    allowedSelfApprovals: allowedSelfApprovalsInput,
    approvalsRequired,
    environments,
    maxTimePeriod,
    requestExpirationTime,
    requireJustification,
    delegatedApproval
  }: TUpdateAccessApprovalPolicy) => {
    const policy = await $findPolicyById(
      policyId,
      actor.org.id,
      `Access approval policy with ID '${policyId}' not found`
    );

    const permission = await $getProjectPermission({
      actor,
      projectId: policy.projectId
    });
    permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.SecretApproval });

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.SecretApproval)) {
      throw new BadRequestError({
        message:
          "Failed to update access approval policy due to plan restriction. Upgrade plan to update access approval policy."
      });
    }

    let envs: { id: string; slug: string }[] = policy.environments;
    if (environments) {
      envs = await projectEnvDAL.find({ $in: { slug: environments }, projectId: policy.projectId });
      if (envs.length !== environments.length) {
        const notFoundEnvs = environments.filter((env) => !envs.find((el) => el.slug === env));
        throw new NotFoundError({ message: `One or more environments not found: ${notFoundEnvs.join(", ")}` });
      }
    }

    const nextSecretPath = secretPath || policy.secretPath;
    const currentEnvSlugs = new Set(policy.environments.map((env) => env.slug));
    const environmentsChanged =
      environments !== undefined &&
      (envs.length !== currentEnvSlugs.size || envs.some((env) => !currentEnvSlugs.has(env.slug)));
    const scopeChanged = nextSecretPath !== policy.secretPath || environmentsChanged;

    const nextDelegatedApproval = delegatedApproval === undefined ? policy.delegatedApproval : delegatedApproval;
    if (nextDelegatedApproval) {
      // we might need to change this in the future to check a specific permission if this is changed on the license server
      await delegatedApprovalService.assertPlanAllowsPolicyEdit(nextDelegatedApproval.type, actor.org.id);
      if (isDelegatedApprovalChanged(policy.delegatedApproval, nextDelegatedApproval)) {
        await delegatedApprovalService.validateConnection(
          { ...nextDelegatedApproval, projectId: policy.projectId },
          actor
        );
      }
    }

    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);
    return secretAccessApprovalPolicyDAL.transaction(async (tx) => {
      const sealed = sealKnexTransaction(tx);
      const lockedPolicy = await approvalPolicyService.within(sealed).lockForUpdate(policy.id);
      if (!lockedPolicy) {
        throw new NotFoundError({ message: `Access approval policy with ID '${policyId}' not found` });
      }

      const current = await $findPolicyById(
        policy.id,
        actor.org.id,
        `Access approval policy with ID '${policyId}' not found`,
        tx
      );
      const existingDelegatedApproval = current.delegatedApproval;
      const delegatedApprovalAfterUpdate =
        delegatedApproval === undefined ? existingDelegatedApproval : delegatedApproval;
      const involvesDelegatedApproval = Boolean(existingDelegatedApproval || delegatedApprovalAfterUpdate);
      const allowedSelfApprovals = allowedSelfApprovalsInput ?? !delegatedApprovalAfterUpdate;
      const reviewers = await $resolveReviewers(
        {
          delegatedApproval: delegatedApprovalAfterUpdate,
          enforcementLevel: enforcementLevel ?? current.enforcementLevel,
          allowedSelfApprovals,
          approvers,
          bypassers,
          approvalsRequired,
          approvals: approvals ?? current.approvals
        },
        { projectId: current.projectId, orgId: actor.org.id },
        tx
      );
      if (involvesDelegatedApproval) await $assertNoPendingRequests(current, tx);

      await approvalPolicyService.within(sealed).changePolicy(policy.id, {
        ...(name !== undefined && { name }),
        ...(enforcementLevel !== undefined && { enforcementLevel: $toPolicyEnforcementLevel(enforcementLevel) }),
        constraints: {
          allowedSelfApprovals,
          requestExpirationTime:
            requestExpirationTime === undefined ? current.requestExpirationTime : requestExpirationTime,
          maxTimePeriod: maxTimePeriod === undefined ? current.maxTimePeriod : maxTimePeriod,
          requireJustification: requireJustification ?? current.requireJustification
        },
        steps: $toPolicySteps(reviewers.steps),
        bypassers: $toPolicyBypassers(reviewers)
      });

      if (scopeChanged) {
        await assertApprovalPolicyEnvironmentCapacity({
          approvalPolicies: approvalPolicyService.within(sealed),
          resourceLimits,
          envs,
          currentEnvIds: current.environments.map((env) => env.id),
          describe: (envSlug, max) =>
            `Environment '${envSlug}' already has the maximum of ${max} approval policies. Delete policies you no longer use there before adding this policy to it.`
        });
        await $replacePolicyScope({ policyId: policy.id, envs, secretPath: nextSecretPath }, tx);
      }

      await $applyDelegatedApprovalChange(
        { policyId: policy.id, existing: existingDelegatedApproval, incoming: delegatedApproval },
        tx
      );

      const [updatedPolicy] = await secretAccessApprovalPolicyDAL.findSecretAccessPolicies({ policyId: policy.id }, tx);
      return updatedPolicy;
    });
  };

  const deleteAccessApprovalPolicy = async ({ policyId, actor }: TDeleteAccessApprovalPolicy) => {
    const policy = await $findPolicyById(
      policyId,
      actor.org.id,
      `Secret approval policy with ID '${policyId}' not found`
    );

    const permission = await $getProjectPermission({
      actor,
      projectId: policy.projectId
    });
    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.SecretApproval });

    await secretAccessApprovalPolicyDAL.transaction(async (tx) => {
      const revokedGrants = await approvalLifecycleService.within(sealKnexTransaction(tx)).deletePolicy(policy.id, {
        revokedByUserId: actor.principal.type === ActorType.USER ? actor.principal.id : null
      });
      // additional_privileges.grantId is ON DELETE SET NULL, so deleting the policy would leave the temporary access in place.
      if (revokedGrants.length) {
        await additionalPrivilegeDAL.delete({ $in: { grantId: revokedGrants.map((grant) => grant.id) } }, tx);
      }
      await alertLifecycleService
        .within(sealKnexTransaction(tx))
        .deleteAlertsForDeletedResource({ resourceType: SECRET_ACCESS_POLICY_RESOURCE_TYPE, resourceId: policy.id });
    });

    return policy;
  };

  const getAccessApprovalPolicyById = async ({ policyId, actor }: TGetAccessApprovalPolicyByIdDTO) => {
    const policy = await $findPolicyById(
      policyId,
      actor.org.id,
      `Cannot find access approval policy with ID ${policyId}`
    );

    const permission = await $getProjectPermission({
      actor,
      projectId: policy.projectId
    });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval });

    return policy;
  };

  const getAccessApprovalPolicyByProjectSlug = async ({ actor, projectSlug }: TListAccessApprovalPoliciesDTO) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    // Anyone in the project should be able to get the policies.
    await $getProjectPermission({ actor, projectId: project.id });

    return secretAccessApprovalPolicyDAL.findSecretAccessPolicies({ projectId: project.id });
  };

  const getAccessPolicyCountByEnvSlug = async ({
    actor,
    projectSlug,
    envSlug
  }: TGetAccessPolicyCountByEnvironmentDTO) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    await $getProjectPermission({ actor, projectId: project.id });

    const environment = await projectEnvDAL.findOne({ projectId: project.id, slug: envSlug });
    if (!environment) throw new NotFoundError({ message: `Environment with slug '${envSlug}' not found` });

    const policies = await secretAccessApprovalPolicyDAL.findSecretAccessPolicies({
      projectId: project.id,
      envId: environment.id
    });
    return { count: policies.length };
  };

  return {
    createAccessApprovalPolicy,
    updateAccessApprovalPolicy,
    deleteAccessApprovalPolicy,
    getAccessApprovalPolicyById,
    getAccessApprovalPolicyByProjectSlug,
    getAccessPolicyCountByEnvSlug
  };
};
