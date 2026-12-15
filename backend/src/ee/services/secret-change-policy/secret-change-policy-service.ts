import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Knex } from "knex";

import { ProjectVersion } from "@app/db/schemas";
import { PlanFeature } from "@app/domains/platform/license/ce/module";
import { ProjectPermissionActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { getResourceLimits } from "@app/lib/resource-limits";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { assertApprovalPolicyEnvironmentCapacity } from "@app/services/approval-policy/approval-policy-environment-limit-fns";
import {
  SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY,
  TAutoApprovalConfig
} from "@app/services/approval-policy/auto-approval/auto-approval-types";
import { assertPolicyTypeSupportsDelegatedApproval } from "@app/services/delegated-approval/delegated-approval-fns";

import { SECRET_CHANGE_POLICY_RESOURCE_TYPE } from "../secret-change-request/secret-change-request-events";
import { RequestState } from "../secret-change-request/secret-change-request-types";
import {
  resolvePolicyForPath,
  secretChangePolicyFnsFactory,
  splitApprovers,
  toSecretChangePolicy
} from "./secret-change-policy-fns";
import {
  TCreateSapDTO,
  TSecretChangePolicy,
  TSecretChangePolicyEnvironment,
  TSecretChangePolicyImport,
  TSecretChangePolicyMethods,
  TSecretChangePolicyServiceFactoryDep
} from "./secret-change-policy-types";

export type TSecretChangePolicyServiceFactory = ReturnType<typeof secretChangePolicyServiceFactory>;

export const secretChangePolicyServiceFactory = ({
  approvalPolicyDAL,
  approvalPolicyStepsDAL,
  approvalPolicyStepApproversDAL,
  approvalPolicyBypassersDAL,
  approvalPolicySecretEnvironmentDAL,
  approvalRequestDAL,
  secretChangePolicyDAL,
  projectEnvDAL,
  projectDAL,
  userDAL,
  secretImportDAL,
  folderDAL,
  secretsPermissionService,
  licenseService,
  autoApprovalService,
  alertLifecycleService
}: TSecretChangePolicyServiceFactoryDep) => {
  const {
    findSecretChangePolicyById,
    findSecretChangePoliciesByEnvId,
    findSecretChangePoliciesByProjectId,
    assertNoPolicyForSecretPath,
    resolveBypassers,
    resolveApproverUserIds,
    verifyPolicyActorsMembership,
    updatePolicy,
    withAutoApproval
  } = secretChangePolicyFnsFactory({
    approvalPolicyDAL,
    approvalPolicyStepsDAL,
    approvalPolicyStepApproversDAL,
    approvalPolicyBypassersDAL,
    approvalPolicySecretEnvironmentDAL,
    secretChangePolicyDAL,
    projectDAL,
    userDAL,
    autoApprovalService
  });

  // Scoped to the actor's org so an id from another tenant reads as not found rather than forbidden.
  const $findSecretChangePolicyOrThrow = async (secretPolicyId: string, organizationId: string) => {
    const [row] = await secretChangePolicyDAL.findSecretChangePolicies({
      policyId: secretPolicyId,
      organizationId
    });
    if (!row) {
      throw new NotFoundError({ message: `Secret approval policy with ID '${secretPolicyId}' not found` });
    }
    return toSecretChangePolicy(row);
  };

  const $validateAutoApproval = (projectId: string, actor: TCreateSapDTO["actor"], config?: TAutoApprovalConfig) =>
    config
      ? autoApprovalService.validateConfig({
          projectId,
          config,
          actor,
          policyType: ApprovalPolicyType.SecretChange,
          availability: SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY
        })
      : undefined;

  const createSecretApprovalPolicy: TSecretChangePolicyMethods["createSecretApprovalPolicy"] = async ({
    name,
    actor,
    approvals,
    approvers,
    bypassers,
    projectId,
    secretPath,
    environment,
    environments,
    enforcementLevel,
    allowedSelfApprovals,
    enforceOnSecretImports,
    bypassForMachineIdentities,
    delegatedApproval,
    autoApproval
  }) => {
    if (delegatedApproval) assertPolicyTypeSupportsDelegatedApproval(ApprovalPolicyType.SecretChange);

    const { groupApprovers, userApprovers, userApproverNames } = splitApprovers(approvers);

    if (!groupApprovers.length && approvals > approvers.length)
      throw new BadRequestError({ message: "Approvals cannot be greater than approvers" });

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionActions.Create, subject: ProjectPermissionSub.SecretApproval });

    const project = await projectDAL.findById(projectId);
    if (!project) {
      throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });
    }
    if (project.version !== ProjectVersion.V3) {
      throw new BadRequestError({
        message:
          "Secret approval policies on the global approval system are only supported on projects that have been upgraded to the latest secrets version. Upgrade the project before creating one."
      });
    }

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.SecretApproval)) {
      throw new BadRequestError({
        message:
          "Failed to create secret approval policy due to plan restriction. Upgrade plan to create secret approval policy."
      });
    }

    const mergedEnvs = (environment ? [environment] : environments) || [];
    if (mergedEnvs.length === 0) {
      throw new BadRequestError({ message: "Must provide either environment or environments" });
    }
    const envs = await projectEnvDAL.find({ $in: { slug: mergedEnvs }, projectId });
    if (!envs.length || envs.length !== mergedEnvs.length) {
      const notFoundEnvs = mergedEnvs.filter((env) => !envs.find((el) => el.slug === env));
      throw new NotFoundError({ message: `One or more environments not found: ${notFoundEnvs.join(", ")}` });
    }

    await assertNoPolicyForSecretPath({ envs, secretPath });

    const { bypasserUserIds, groupBypassers } = await resolveBypassers(bypassers);
    const userApproverIds = await resolveApproverUserIds({ userApprovers, userApproverNames });

    await verifyPolicyActorsMembership({
      userApproverIds,
      groupApprovers,
      bypasserUserIds,
      groupBypassers,
      orgId: actor.org.id,
      projectId
    });

    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);
    const autoApprovalConfig = await $validateAutoApproval(projectId, actor, autoApproval);

    const policy = await approvalPolicyDAL.transaction(async (tx) => {
      await assertApprovalPolicyEnvironmentCapacity(
        {
          approvalPolicySecretEnvironmentDAL,
          resourceLimits,
          envs,
          describe: (envSlug, max) =>
            `Environment '${envSlug}' already has the maximum of ${max} approval policies. Delete policies you no longer use before creating another.`
        },
        tx
      );

      const doc = await approvalPolicyDAL.create(
        {
          projectId,
          organizationId: actor.org.id,
          type: ApprovalPolicyType.SecretChange,
          name,
          enforcementLevel,
          bypassForMachineIdentities,
          conditions: { version: 1, conditions: [] },
          constraints: { version: 1, constraints: { allowedSelfApprovals, enforceOnSecretImports } },
          scopeType: null,
          scopeId: null
        },
        tx
      );

      const step = await approvalPolicyStepsDAL.create(
        {
          policyId: doc.id,
          stepNumber: 1,
          requiredApprovals: approvals
        },
        tx
      );

      await approvalPolicyStepApproversDAL.insertMany(
        [
          ...userApproverIds.map((userId) => ({ policyStepId: step.id, userId, groupId: null })),
          ...groupApprovers.map((groupId) => ({ policyStepId: step.id, userId: null, groupId }))
        ],
        tx
      );

      await approvalPolicyBypassersDAL.insertMany(
        [
          ...bypasserUserIds.map((userId) => ({ policyId: doc.id, userId, groupId: null })),
          ...groupBypassers.map((groupId) => ({ policyId: doc.id, userId: null, groupId }))
        ],
        tx
      );

      await approvalPolicySecretEnvironmentDAL.insertMany(
        envs.map((env) => ({ policyId: doc.id, envId: env.id, secretPath })),
        tx
      );

      if (autoApprovalConfig) {
        await autoApprovalService.replaceConfig(doc.id, autoApprovalConfig, tx);
      }

      const [row] = await secretChangePolicyDAL.findSecretChangePolicies({ policyId: doc.id }, tx);
      const [created] = await withAutoApproval([toSecretChangePolicy(row)], tx);
      return created;
    });

    return policy;
  };

  const updateSecretApprovalPolicy: TSecretChangePolicyMethods["updateSecretApprovalPolicy"] = async ({
    secretPolicyId,
    name,
    actor,
    approvals,
    approvers,
    bypassers,
    secretPath,
    environments,
    enforcementLevel,
    allowedSelfApprovals,
    enforceOnSecretImports,
    bypassForMachineIdentities,
    delegatedApproval,
    autoApproval
  }) => {
    if (delegatedApproval) assertPolicyTypeSupportsDelegatedApproval(ApprovalPolicyType.SecretChange);

    const { groupApprovers, userApprovers, userApproverNames } = splitApprovers(approvers);

    const policy = await $findSecretChangePolicyOrThrow(secretPolicyId, actor.org.id);

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: policy.projectId });
    permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.SecretApproval });

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.SecretApproval)) {
      throw new BadRequestError({
        message:
          "Failed to update secret approval policy due to plan restriction. Upgrade plan to update secret approval policy."
      });
    }

    let requestedEnvs: TSecretChangePolicyEnvironment[] | undefined;
    if (environments) {
      const envSlugs = [...new Set(environments)];
      if (!envSlugs.length) {
        throw new BadRequestError({ message: "At least one environment must be provided" });
      }
      const foundEnvs = await projectEnvDAL.find({ $in: { slug: envSlugs }, projectId: policy.projectId });
      if (foundEnvs.length !== envSlugs.length) {
        const notFoundEnvs = envSlugs.filter((slug) => !foundEnvs.find((el) => el.slug === slug));
        throw new NotFoundError({ message: `One or more environments not found: ${notFoundEnvs.join(", ")}` });
      }
      requestedEnvs = foundEnvs.map(({ id, slug, name: envName }) => ({ id, slug, name: envName }));
    }

    const { bypasserUserIds, groupBypassers } = await resolveBypassers(bypassers);
    const userApproverIds = await resolveApproverUserIds({ userApprovers, userApproverNames });

    await verifyPolicyActorsMembership({
      userApproverIds,
      groupApprovers,
      bypasserUserIds,
      groupBypassers,
      orgId: actor.org.id,
      projectId: policy.projectId
    });

    const autoApprovalConfig = await $validateAutoApproval(policy.projectId, actor, autoApproval);

    return updatePolicy({
      policy,
      resourceLimits: await getResourceLimits(licenseService, actor.org.id),
      name,
      approvals,
      secretPath,
      enforcementLevel,
      allowedSelfApprovals,
      enforceOnSecretImports,
      bypassForMachineIdentities,
      requestedEnvs,
      approverCount: approvers.length,
      userApproverIds,
      groupApprovers,
      bypasserUserIds,
      groupBypassers,
      autoApproval: autoApprovalConfig
    });
  };

  const deleteSecretApprovalPolicy: TSecretChangePolicyMethods["deleteSecretApprovalPolicy"] = async ({
    secretPolicyId,
    actor
  }) => {
    const policy = await $findSecretChangePolicyOrThrow(secretPolicyId, actor.org.id);

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: policy.projectId });
    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.SecretApproval });

    await approvalPolicyDAL.transaction(async (tx) => {
      const lockedPolicy = await approvalPolicyDAL.findByIdForUpdate(policy.id, tx);
      if (!lockedPolicy) {
        throw new NotFoundError({ message: `Secret approval policy with ID '${policy.id}' not found` });
      }
      await approvalRequestDAL.update(
        { policyId: policy.id, status: RequestState.Open },
        { status: RequestState.Closed },
        tx
      );
      await alertLifecycleService
        .within(sealKnexTransaction(tx))
        .deleteAlertsForDeletedResource({ resourceType: SECRET_CHANGE_POLICY_RESOURCE_TYPE, resourceId: policy.id });
      await approvalPolicyDAL.deleteById(policy.id, tx);
    });

    return { ...policy, deletedAt: new Date() };
  };

  const getSecretApprovalPolicyById: TSecretChangePolicyMethods["getSecretApprovalPolicyById"] = async ({
    actor,
    sapId
  }) => {
    const policy = await $findSecretChangePolicyOrThrow(sapId, actor.org.id);

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: policy.projectId });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval });

    const [withRules] = await withAutoApproval([policy]);
    return withRules;
  };

  const getSecretApprovalPolicyByProjectId: TSecretChangePolicyMethods["getSecretApprovalPolicyByProjectId"] = async ({
    actor,
    projectId
  }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval });

    const policies = await findSecretChangePoliciesByProjectId(projectId);
    return withAutoApproval(policies.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()));
  };

  const $findEnvPolicies = async (projectId: string, environment: string, tx?: Knex) => {
    const env = await projectEnvDAL.findOne({ slug: environment, projectId }, tx);
    if (!env) {
      throw new NotFoundError({
        message: `Environment with slug '${environment}' not found in project with ID ${projectId}`
      });
    }
    return findSecretChangePoliciesByEnvId(env.id, tx);
  };

  const getSecretApprovalPolicy: TSecretChangePolicyMethods["getSecretApprovalPolicy"] = async (
    projectId,
    environment,
    path,
    tx
  ) => {
    const policies = await $findEnvPolicies(projectId, environment, tx);
    if (!policies.length) return;
    return resolvePolicyForPath(policies, removeTrailingSlash(path));
  };

  const getSecretApprovalPolicyByPaths: TSecretChangePolicyMethods["getSecretApprovalPolicyByPaths"] = async (
    projectId,
    environment,
    secretPaths,
    tx
  ) => {
    const policyByPath = new Map<string, TSecretChangePolicy>();
    const policies = await $findEnvPolicies(projectId, environment, tx);
    if (!policies.length) return policyByPath;

    for (const path of secretPaths) {
      const policy = resolvePolicyForPath(policies, removeTrailingSlash(path));
      if (policy) policyByPath.set(path, policy);
    }
    return policyByPath;
  };

  const getSecretApprovalPolicyOfFolder: TSecretChangePolicyMethods["getSecretApprovalPolicyOfFolder"] = async ({
    projectId,
    actor,
    environment,
    secretPath
  }) => {
    await secretsPermissionService.getSecretsPermission({ actor, projectId });

    return getSecretApprovalPolicy(projectId, environment, secretPath);
  };

  // Any project member reads the board, so it says only whether rules exist; the rules themselves stay
  // behind Read on SecretApproval.
  const getSecretApprovalPolicyBoard: TSecretChangePolicyMethods["getSecretApprovalPolicyBoard"] = async (dto) => {
    const policy = await getSecretApprovalPolicyOfFolder(dto);
    if (!policy) return undefined;
    const stored = (await autoApprovalService.findByPolicyIds([policy.id])).get(policy.id);
    return { ...policy, hasAutoApproval: Boolean(stored?.rules.length) };
  };

  // Imports from the same project in the folders this policy governs. A folder governed by a more specific
  // policy is left out, since this one does not apply there.
  const listSecretApprovalPolicyImports: TSecretChangePolicyMethods["listSecretApprovalPolicyImports"] = async ({
    sapId,
    isReplication,
    actor
  }) => {
    const policy = await $findSecretChangePolicyOrThrow(sapId, actor.org.id);

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: policy.projectId });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval });

    const imports = await secretImportDAL.findSameProjectImportsByEnvIds(
      policy.environments.map(({ id }) => id),
      { isReplication }
    );
    if (!imports.length) return [];

    const folders = await folderDAL.findSecretPathByFolderIds(policy.projectId, [
      ...new Set(imports.map(({ folderId }) => folderId))
    ]);
    const folderPathById = new Map(
      folders.filter(Boolean).map((folder) => [folder!.id, folder!.path] as [string, string])
    );

    const coveredImports: TSecretChangePolicyImport[] = [];
    for (const env of policy.environments) {
      // eslint-disable-next-line no-await-in-loop
      const envPolicies = await findSecretChangePoliciesByEnvId(env.id);
      imports
        .filter(({ envId }) => envId === env.id)
        .forEach((secretImport) => {
          const folderPath = folderPathById.get(secretImport.folderId);
          if (!folderPath) return;
          if (resolvePolicyForPath(envPolicies, folderPath)?.id !== policy.id) return;
          if (
            !permission.can({
              action: ProjectPermissionActions.Read,
              subject: ProjectPermissionSub.SecretImports,
              fields: { environment: env.slug, secretPath: folderPath }
            })
          ) {
            return;
          }
          coveredImports.push({
            id: secretImport.id,
            environment: { slug: secretImport.environmentSlug, name: secretImport.environmentName },
            secretPath: folderPath,
            sourceEnvironment: { slug: secretImport.sourceEnvironmentSlug, name: secretImport.sourceEnvironmentName },
            sourceSecretPath: secretImport.importPath,
            isReplication: Boolean(secretImport.isReplication)
          });
        });
    }
    return coveredImports;
  };

  const getAutoApprovalCatalog: TSecretChangePolicyMethods["getAutoApprovalCatalog"] = async ({ actor, projectId }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.SecretApproval });

    return autoApprovalService.getCatalog({
      projectId,
      actor,
      policyType: ApprovalPolicyType.SecretChange,
      availability: SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY
    });
  };

  const listAutoApprovalOptions: TSecretChangePolicyMethods["listAutoApprovalOptions"] = async ({
    actor,
    projectId,
    ...query
  }) => {
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });
    // Values are only picked while writing a policy, and someone creating one may not be able to edit others
    if (
      !permission.can({ action: ProjectPermissionActions.Create, subject: ProjectPermissionSub.SecretApproval }) &&
      !permission.can({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.SecretApproval })
    ) {
      permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.SecretApproval });
    }

    return autoApprovalService.listOptions({
      ...query,
      projectId,
      actor,
      policyType: ApprovalPolicyType.SecretChange,
      availability: SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY
    });
  };

  return {
    getAutoApprovalCatalog,
    listAutoApprovalOptions,
    listSecretApprovalPolicyImports,
    findSecretChangePolicyById,
    createSecretApprovalPolicy,
    updateSecretApprovalPolicy,
    deleteSecretApprovalPolicy,
    getSecretApprovalPolicy,
    getSecretApprovalPolicyByPaths,
    getSecretApprovalPolicyByProjectId,
    getSecretApprovalPolicyOfFolder,
    getSecretApprovalPolicyBoard,
    getSecretApprovalPolicyById
  };
};
