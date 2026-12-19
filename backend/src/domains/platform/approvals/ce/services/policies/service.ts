import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";

import { ApprovalPolicy, TCreateApprovalPolicyInput } from "../../models/approval-policy";
import { ApproverIdentity } from "../../models/approver-identity";
import { toAutoApprovalPolicyResponse } from "../../models/auto-approval-rules";
import {
  TAutoApprovalConfig,
  TAutoApprovalOption,
  TAutoApprovalPolicyResponse
} from "../../models/auto-approval-types";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestClosure,
  ApprovalRequestStatus,
  AutoApprovalBuiltInSubject,
  EnforcementLevel,
  PolicyManagementAction
} from "../../models/enums";
import { PolicySecretEnvironment } from "../../models/policy-secret-environment";
import { PolicyStep, TPolicyStepRecord } from "../../models/policy-step";
import { TAutoApprovalCatalog } from "../auto-approval/service";
import {
  TApprovalActor,
  TApprovalApprover,
  TApprovalPolicyView,
  TApprovalsStores,
  TApproverLookup,
  TAutoApprovalConfigInput,
  TRequestableScope
} from "../dependencies";
import { ApprovalContext, PRIMARY, TApprovalsPoolStores } from "../helpers/approval-context";
import { presentPolicy, TPolicyResponse } from "../helpers/presenters";

export type TPolicyStepInput = {
  name?: string | null;
  requiredApprovals: number;
  notifyApprovers?: boolean | null;
  approvers: TApprovalApprover[];
};

export type TCreatePolicyInput = {
  scope: ApprovalPolicyScope;
  scopeId: string;
  name: string;
  maxRequestTtl?: string | null;
  conditions: unknown;
  constraints: unknown;
  steps: TPolicyStepInput[];
  bypassForMachineIdentities?: boolean;
  enforcementLevel?: EnforcementLevel;
  bypassers?: TApprovalApprover[];
  autoApproval?: TAutoApprovalConfig;
};

export type TUpdatePolicyInput = Partial<Omit<TCreatePolicyInput, "scope" | "scopeId">>;

export type TScopeConfiguration = {
  steps: { requiredApprovals: number; approvers: TApprovalApprover[] }[];
  bypassers: TApprovalApprover[];
  autoApproval: TAutoApprovalPolicyResponse;
};

export type TApprovalPolicyTransaction = {
  createScopePolicy(input: TCreateApprovalPolicyInput): Promise<TApprovalPolicyView>;
  // Reads through the caller's transaction, without a lock.
  findPolicy(policyId: string): Promise<TApprovalPolicyView | null>;
  // Takes a share lock that a policy update waits out, for a request checked against the policy as it stands.
  lockForShare(policyId: string): Promise<TApprovalPolicyView | null>;
  // Takes the row lock an update holds; false when the policy is gone.
  lockForUpdate(policyId: string): Promise<boolean>;
  // Changes only what the caller passes.
  changePolicy(policyId: string, changes: TPolicyChangesInput): Promise<void>;
  // The environments and secret path a secrets management policy governs.
  addSecretEnvironments(policyId: string, environments: TSecretEnvironmentInput[]): Promise<void>;
  removeSecretEnvironments(policyId: string): Promise<void>;
  lockSecretEnvironments(policyId: string): Promise<void>;
  findSecretAccessPolicyForPath(input: TSecretAccessPathInput): Promise<TSecretAccessPathMatch | null>;
  findPolicyInEnvironment(envId: string): Promise<{ policyName: string; policyType: ApprovalPolicyType } | null>;
  // Distinct policies per environment; an environment with none is left out.
  countPoliciesByEnvIds(envIds: string[]): Promise<Record<string, number>>;
};

export type TSecretEnvironmentInput = { envId: string; secretPath: string };

export type TSecretAccessPathInput = { envIds: string[]; secretPath: string; excludePolicyId?: string };

export type TSecretAccessPathMatch = { policyId: string; policyName: string; envId: string };

export type TPolicyChangesInput = {
  name?: string;
  enforcementLevel?: EnforcementLevel;
  bypassForMachineIdentities?: boolean;
  constraints?: unknown;
  steps?: TPolicyStepRecord[];
  bypassers?: TApprovalApprover[];
};

export type TApprovalPolicyService = {
  create(
    policyType: ApprovalPolicyType,
    input: TCreatePolicyInput,
    actor: TApprovalActor
  ): Promise<{ policy: Omit<TPolicyResponse, "steps"> & { steps: TPolicyStepInput[] } }>;
  list(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    actor: TApprovalActor
  ): Promise<{ policies: TPolicyResponse[]; projectId: string }>;
  getById(
    policyId: string,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ): Promise<{ policy: TPolicyResponse }>;
  updateById(
    policyId: string,
    input: TUpdatePolicyInput,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ): Promise<{ policy: TPolicyResponse }>;
  deleteById(
    policyId: string,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ): Promise<{ policyId: string; projectId: string }>;
  getScopeConfiguration(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    actor: TApprovalActor
  ): Promise<TScopeConfiguration>;
  setScopeConfiguration(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    input: {
      steps: { requiredApprovals: number; approvers: TApprovalApprover[] }[];
      bypassers?: TApprovalApprover[];
      autoApproval?: TCreatePolicyInput["autoApproval"];
      name: string;
      conditions: unknown;
      constraints: unknown;
    },
    actor: TApprovalActor
  ): Promise<{ policyId: string | null }>;
  matchPolicy(policyType: ApprovalPolicyType, projectId: string, inputs: unknown): Promise<TApprovalPolicyView | null>;
  getRequestableScopes(
    policyType: ApprovalPolicyType,
    scopeType: ApprovalPolicyScope,
    scopeIds: string[]
  ): Promise<TRequestableScope[]>;
  getBypassableScopeIds(
    policyType: ApprovalPolicyType,
    scopeType: ApprovalPolicyScope,
    scopeIds: string[],
    actor: Pick<TApprovalActor, "id" | "type" | "orgId">
  ): Promise<string[]>;
  getAutoApprovalCatalog(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    actor: TApprovalActor
  ): Promise<TAutoApprovalCatalog & { projectId: string }>;
  listAutoApprovalOptions(
    policyType: ApprovalPolicyType,
    input: {
      scope: ApprovalPolicyScope;
      scopeId: string;
      connectionId: string;
      subject: string;
      constraint: string;
      search?: string;
      siblings: Record<string, string[]>;
      selected: string[];
    },
    actor: TApprovalActor
  ): Promise<{ options: TAutoApprovalOption[] }>;
  // For a product that owns one policy per resource and edits it inside its own transaction (a code signing
  // signer). The caller has authorized the actor and checked the approvers.
  within(tx: TTransaction): TApprovalPolicyTransaction;
  // No permission check: for a product refusing to remove a member its policies still name.
  listPoliciesNamingApprover(filter: TApproverLookup): Promise<{ id: string; name: string }[]>;
  // A secret access policy, other than the excluded one, governing exactly this path in one of the environments.
  findSecretAccessPolicyForPath(input: TSecretAccessPathInput): Promise<TSecretAccessPathMatch | null>;
};

const toStepRecord = (step: TPolicyStepInput) => ({
  name: step.name ?? null,
  requiredApprovals: step.requiredApprovals,
  notifyApprovers: step.notifyApprovers ?? null,
  approvers: step.approvers ?? []
});

const isUniqueViolation = (error: unknown) =>
  error instanceof DatabaseError && (error.error as { code?: string } | undefined)?.code === "23505";

export class ApprovalPolicyService implements TApprovalPolicyService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext
  ) {}

  private assertBypassSupported(
    policyType: string,
    input: { enforcementLevel?: EnforcementLevel; bypassers?: TApprovalApprover[] }
  ) {
    if (
      !this.context.findType(policyType)?.isBreakGlassEligible &&
      (input.enforcementLevel === EnforcementLevel.Soft || (input.bypassers && input.bypassers.length > 0))
    ) {
      throw new RuleViolationError({ message: `Bypassing approval is not supported for ${policyType} policies` });
    }
  }

  private async validateAutoApproval(
    policyType: ApprovalPolicyType,
    projectId: string,
    autoApproval: TCreatePolicyInput["autoApproval"],
    actor: TApprovalActor
  ): Promise<TAutoApprovalConfigInput | undefined> {
    const type = this.context.findType(policyType);
    const configures = Boolean(autoApproval?.rules.length || autoApproval?.inputs.length);
    if (configures && !type?.supportsAutoApproval) {
      throw new RuleViolationError({ message: `Auto-approval rules aren't available for ${policyType} policies` });
    }
    const checksDevice = autoApproval?.rules.some((rule) =>
      rule.conditions.some((condition) => condition.subject === AutoApprovalBuiltInSubject.DevicePosture)
    );
    if (checksDevice && !type?.supportsDevicePosture) {
      throw new RuleViolationError({ message: `Device posture checks aren't available for ${policyType} policies` });
    }
    if (!autoApproval) return undefined;
    return this.context.autoApproval.validateConfig({ projectId, config: autoApproval, actor, policyType });
  }

  private async loadForManagement(
    policyId: string,
    actor: TApprovalActor,
    action: PolicyManagementAction,
    policyType: ApprovalPolicyType
  ): Promise<ApprovalPolicy> {
    const policy = await this.stores.approvalPolicyStore.findById(policyId);
    if (!policy) throw new EntityNotFoundError({ message: "Policy not found" });

    await this.context.assertCanManagePolicy(policy, actor, action, policy.type);
    if (policy.type !== policyType) {
      throw new RuleViolationError({ message: `Policy type mismatch: expected ${policyType}, got ${policy.type}` });
    }
    return policy;
  }

  within(tx: TTransaction): TApprovalPolicyTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      createScopePolicy: (input) =>
        runner.run(async ({ stores }) =>
          (await stores.approvalPolicyStore.create(ApprovalPolicy.create(input))).toJSON()
        ),
      findPolicy: (policyId) =>
        runner.run(
          async ({ stores }) => (await stores.approvalPolicyStore.findById(policyId, PRIMARY))?.toJSON() ?? null
        ),
      lockForShare: (policyId) =>
        runner.run(
          async ({ stores }) => (await stores.approvalPolicyStore.findByIdForShare(policyId))?.toJSON() ?? null
        ),
      lockForUpdate: (policyId) =>
        runner.run(async ({ stores }) => Boolean(await stores.approvalPolicyStore.findByIdForUpdate(policyId))),
      changePolicy: (policyId, { name, enforcementLevel, bypassForMachineIdentities, constraints, steps, bypassers }) =>
        runner.run(async ({ stores }) => {
          const policy = await stores.approvalPolicyStore.findByIdForUpdate(policyId);
          if (!policy) throw new EntityNotFoundError({ message: "Policy not found" });
          if (name !== undefined) policy.rename(name);
          if (enforcementLevel !== undefined) policy.changeEnforcement(enforcementLevel);
          if (bypassForMachineIdentities !== undefined) policy.changeMachineIdentityBypass(bypassForMachineIdentities);
          if (constraints !== undefined) policy.changeConstraints(constraints);
          if (steps !== undefined) policy.changeSteps(steps);
          if (bypassers !== undefined) policy.changeBypassers(bypassers);
          await stores.approvalPolicyStore.save(policy);
        }),
      addSecretEnvironments: (policyId, environments) =>
        runner.run(({ stores }) =>
          stores.policySecretEnvironmentStore.create(
            environments.map(({ envId, secretPath }) =>
              PolicySecretEnvironment.restore({ policyId, envId, secretPath })
            )
          )
        ),
      removeSecretEnvironments: (policyId) =>
        runner.run(({ stores }) => stores.policySecretEnvironmentStore.deleteByPolicyId(policyId)),
      lockSecretEnvironments: (policyId) =>
        runner.run(({ stores }) => stores.policySecretEnvironmentStore.lockByPolicyId(policyId)),
      findSecretAccessPolicyForPath: (input) =>
        runner.run(({ stores }) => stores.policySecretEnvironmentStore.findSecretAccessPolicyForPath(input)),
      findPolicyInEnvironment: (envId) =>
        runner.run(({ stores }) => stores.policySecretEnvironmentStore.findPolicyInEnvironment(envId)),
      countPoliciesByEnvIds: (envIds) =>
        runner.run(({ stores }) => stores.policySecretEnvironmentStore.countPoliciesByEnvIds(envIds))
    };
  }

  listPoliciesNamingApprover(filter: TApproverLookup) {
    return this.stores.approvalPolicyStore.listNamingApprover(filter);
  }

  findSecretAccessPolicyForPath(input: TSecretAccessPathInput) {
    return this.stores.policySecretEnvironmentStore.findSecretAccessPolicyForPath(input);
  }

  async create(policyType: ApprovalPolicyType, input: TCreatePolicyInput, actor: TApprovalActor) {
    const { projectId, scopeType, scopeId } = await this.context.resolveScope(input.scope, input.scopeId, policyType);
    const type = this.context.findType(policyType);

    // resolveScope enforces a type's scope only for scopes it resolves itself, so a type pinned to a registered scope
    // (an Application) is checked here.
    if (type?.scopeType && !type.resolveScope && scopeType !== type.scopeType) {
      throw new RuleViolationError({ message: `${policyType} policies must use the ${type.scopeType} scope` });
    }

    await this.context.assertCanManagePolicy(
      { projectId, scopeType, scopeId },
      actor,
      PolicyManagementAction.Create,
      policyType
    );
    await type?.beforeCreatePolicy?.({ projectId, actor });
    this.assertBypassSupported(policyType, input);

    const onePolicyPerScope = Boolean(type?.singlePolicyPerScope && scopeId);
    if (onePolicyPerScope) {
      const existing = await this.stores.approvalPolicyStore.findOneInScope({ type: policyType, scopeType, scopeId });
      if (existing) {
        throw new RuleViolationError({
          message: `An approval policy named '${existing.name}' already governs this scope. Update it instead of creating another.`
        });
      }
    }
    await type?.assertWithinPolicyLimit?.({ actor, reads: this.context.reads });

    const bypassers = input.bypassers ?? [];
    const policy = ApprovalPolicy.create({
      projectId,
      organizationId: actor.orgId,
      type: policyType,
      name: input.name,
      maxRequestTtl: input.maxRequestTtl,
      conditions: input.conditions,
      constraints: input.constraints,
      steps: input.steps.map(toStepRecord),
      bypassers,
      bypassForMachineIdentities: input.bypassForMachineIdentities ?? false,
      enforcementLevel: input.enforcementLevel ?? EnforcementLevel.Hard,
      scopeType,
      scopeId
    });

    await this.context.verifyPolicyActors({
      policyType,
      projectId,
      orgId: actor.orgId,
      scopeType,
      scopeId,
      approvers: input.steps.flatMap((step) => step.approvers ?? []),
      bypassers
    });
    const autoApprovalConfig = await this.validateAutoApproval(policyType, projectId, input.autoApproval, actor);

    try {
      return await this.transactionRunner.run(async ({ stores }) => {
        const created = await stores.approvalPolicyStore.create(policy);
        if (autoApprovalConfig) await stores.autoApprovalConfigStore.replace(created.id, autoApprovalConfig);
        const config = (await stores.autoApprovalConfigStore.findByPolicyIds([created.id])).get(created.id);
        return {
          policy: {
            ...presentPolicy(created, toAutoApprovalPolicyResponse(config?.toJSON())),
            steps: input.steps,
            bypassers
          }
        };
      });
    } catch (error) {
      if (onePolicyPerScope && isUniqueViolation(error)) {
        throw new RuleViolationError({
          message: "An approval policy already governs this scope. Update it instead of creating another."
        });
      }
      throw error;
    }
  }

  async list(policyType: ApprovalPolicyType, scope: ApprovalPolicyScope, inputScopeId: string, actor: TApprovalActor) {
    const resolved = await this.context.resolveScope(scope, inputScopeId, policyType);
    await this.context.assertCanManagePolicy(resolved, actor, PolicyManagementAction.Read, policyType);

    const policies = await this.stores.approvalPolicyStore.listByScope({
      type: policyType,
      projectId: resolved.projectId,
      scopeType: resolved.scopeType,
      scopeId: resolved.scopeId
    });
    const configs = await this.stores.autoApprovalConfigStore.findByPolicyIds(policies.map((policy) => policy.id));
    return {
      policies: policies.map((policy) =>
        presentPolicy(policy, toAutoApprovalPolicyResponse(configs.get(policy.id)?.toJSON()))
      ),
      projectId: resolved.projectId
    };
  }

  async getById(policyId: string, actor: TApprovalActor, policyType: ApprovalPolicyType) {
    const policy = await this.loadForManagement(policyId, actor, PolicyManagementAction.Read, policyType);
    const config = (await this.stores.autoApprovalConfigStore.findByPolicyIds([policy.id])).get(policy.id);
    return { policy: presentPolicy(policy, toAutoApprovalPolicyResponse(config?.toJSON())) };
  }

  async updateById(policyId: string, input: TUpdatePolicyInput, actor: TApprovalActor, policyType: ApprovalPolicyType) {
    const policy = await this.loadForManagement(policyId, actor, PolicyManagementAction.Edit, policyType);
    this.assertBypassSupported(policy.type, input);

    const steps = input.steps?.map(toStepRecord);
    if (steps) PolicyStep.assertCanComplete(steps);

    await this.context.verifyPolicyActors({
      policyType: policy.type,
      projectId: policy.projectId,
      orgId: actor.orgId,
      scopeType: policy.scopeType,
      scopeId: policy.scopeId,
      approvers: input.steps?.flatMap((step) => step.approvers ?? []) ?? [],
      bypassers: input.bypassers ?? []
    });
    const autoApprovalConfig = await this.validateAutoApproval(
      policy.type as ApprovalPolicyType,
      policy.projectId,
      input.autoApproval,
      actor
    );
    const type = this.context.findType(policy.type);

    const updated = await this.transactionRunner.run(async ({ stores }) => {
      const locked = await stores.approvalPolicyStore.findByIdForUpdate(policyId);
      if (!locked) throw new EntityNotFoundError({ message: "Policy not found" });
      if (input.name !== undefined) locked.rename(input.name);
      if (input.maxRequestTtl !== undefined) locked.changeMaxRequestTtl(input.maxRequestTtl);
      if (input.conditions !== undefined) locked.changeConditions(input.conditions);
      if (input.constraints !== undefined) {
        locked.changeConstraints(
          type?.updateConstraints
            ? type.updateConstraints(locked.toJSON().constraints.constraints, input.constraints)
            : input.constraints
        );
      }
      if (input.bypassForMachineIdentities !== undefined) {
        locked.changeMachineIdentityBypass(input.bypassForMachineIdentities);
      }
      if (input.enforcementLevel !== undefined) locked.changeEnforcement(input.enforcementLevel);
      if (steps) locked.changeSteps(steps);
      if (input.bypassers !== undefined) locked.changeBypassers(input.bypassers);

      const saved = await stores.approvalPolicyStore.save(locked);
      if (autoApprovalConfig) await stores.autoApprovalConfigStore.replace(policyId, autoApprovalConfig);
      const config = (await stores.autoApprovalConfigStore.findByPolicyIds([policyId])).get(policyId);
      return presentPolicy(saved, toAutoApprovalPolicyResponse(config?.toJSON()));
    });

    return { policy: updated };
  }

  async deleteById(policyId: string, actor: TApprovalActor, policyType: ApprovalPolicyType) {
    const policy = await this.loadForManagement(policyId, actor, PolicyManagementAction.Delete, policyType);

    const cancelled = await this.transactionRunner.run(async ({ stores, tx }) => {
      const closed = await stores.approvalRequestStore.closePending({ policyId }, ApprovalRequestStatus.Cancelled);
      await stores.approvalPolicyStore.deleteById(policyId);
      await this.context.emitWithin(tx, ApprovalRequestClosure.Cancelled, closed);
      return closed;
    });

    const type = this.context.findType(policy.type);
    for (const request of cancelled) {
      // eslint-disable-next-line no-await-in-loop
      await type?.postRejectionRoutine?.(request.toJSON());
    }

    return { policyId, projectId: policy.projectId };
  }

  async getScopeConfiguration(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    actor: TApprovalActor
  ): Promise<TScopeConfiguration> {
    const { policies } = await this.list(policyType, scope, scopeId, actor);
    const policy = policies[0];
    return policy
      ? {
          steps: policy.steps.map((step) => ({ requiredApprovals: step.requiredApprovals, approvers: step.approvers })),
          bypassers: policy.bypassers.map((bypasser) => ({ type: bypasser.type, id: bypasser.id })),
          autoApproval: policy.autoApproval
        }
      : { steps: [], bypassers: [], autoApproval: toAutoApprovalPolicyResponse() };
  }

  async setScopeConfiguration(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    input: Parameters<TApprovalPolicyService["setScopeConfiguration"]>[3],
    actor: TApprovalActor
  ) {
    const { projectId } = await this.context.resolveScope(scope, scopeId, policyType);
    const [existing] = await this.stores.approvalPolicyStore.listByScope({
      type: policyType,
      projectId,
      scopeType: scope,
      scopeId
    });

    const hasApprovers = input.steps.some((step) => step.approvers.length > 0);
    // An omitted config leaves the stored rules in place, so they still count.
    const hasRules = input.autoApproval
      ? input.autoApproval.rules.length > 0
      : Boolean(
          existing &&
          (await this.stores.autoApprovalConfigStore.findByPolicyIds([existing.id])).get(existing.id)?.hasRules
        );

    if (!hasApprovers && !hasRules) {
      if (existing) await this.deleteById(existing.id, actor, policyType);
      return { policyId: existing?.id ?? null };
    }

    // Without approvers the policy keeps no steps, and only its rules can approve a request.
    const steps = hasApprovers ? input.steps.map((step) => ({ ...step, notifyApprovers: true })) : [];
    const bypassFields = input.bypassers ? { bypassers: input.bypassers } : {};
    const autoApprovalUpdate = input.autoApproval ? { autoApproval: input.autoApproval } : {};

    if (existing) {
      const { policy } = await this.updateById(
        existing.id,
        { steps, ...bypassFields, ...autoApprovalUpdate },
        actor,
        policyType
      );
      return { policyId: policy.id };
    }

    const { policy } = await this.create(
      policyType,
      {
        scope,
        scopeId,
        name: input.name,
        conditions: input.conditions,
        constraints: input.constraints,
        steps,
        ...bypassFields,
        ...autoApprovalUpdate
      },
      actor
    );
    return { policyId: policy.id };
  }

  matchPolicy(policyType: ApprovalPolicyType, projectId: string, inputs: unknown) {
    return this.context.type(policyType).matchPolicy(this.context.reads, projectId, inputs);
  }

  async getRequestableScopes(policyType: ApprovalPolicyType, scopeType: ApprovalPolicyScope, scopeIds: string[]) {
    if (scopeIds.length === 0) return [];
    return this.stores.approvalPolicyStore.listRequestableScopes({ type: policyType, scopeType, scopeIds });
  }

  async getBypassableScopeIds(
    policyType: ApprovalPolicyType,
    scopeType: ApprovalPolicyScope,
    scopeIds: string[],
    actor: Pick<TApprovalActor, "id" | "type" | "orgId">
  ) {
    if (scopeIds.length === 0 || actor.type !== ActorType.USER) return [];

    const policies = await this.stores.approvalPolicyStore.listInScopes({ type: policyType, scopeType, scopeIds });
    if (policies.length === 0) return [];

    const identity = ApproverIdentity.of(actor.id, await this.context.userGroupIds(actor));
    return policies
      .filter((policy) => policy.namesBypasser(identity))
      .map((policy) => policy.scopeId)
      .filter((id): id is string => Boolean(id));
  }

  async getAutoApprovalCatalog(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    inputScopeId: string,
    actor: TApprovalActor
  ) {
    const resolved = await this.context.resolveScope(scope, inputScopeId, policyType);
    await this.context.assertCanManagePolicy(resolved, actor, PolicyManagementAction.Read, policyType);
    const catalog = await this.context.autoApproval.getCatalog({
      projectId: resolved.projectId,
      actor,
      policyType
    });
    return { ...catalog, projectId: resolved.projectId };
  }

  async listAutoApprovalOptions(
    policyType: ApprovalPolicyType,
    input: Parameters<TApprovalPolicyService["listAutoApprovalOptions"]>[1],
    actor: TApprovalActor
  ) {
    const { scope, scopeId, ...options } = input;
    const resolved = await this.context.resolveScope(scope, scopeId, policyType);
    await this.context.assertCanManagePolicy(resolved, actor, PolicyManagementAction.Edit, policyType);
    return this.context.autoApproval.listOptions({
      projectId: resolved.projectId,
      actor,
      policyType,
      ...options
    });
  }
}
