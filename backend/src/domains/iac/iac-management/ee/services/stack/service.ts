import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  QuotaExceededError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  ProjectPermissionIacRunActions,
  ProjectPermissionIacSettingsActions,
  ProjectPermissionIacStateActions,
  ProjectPermissionIacVariableActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { IacRun } from "../../models/iac-run";
import { IacStack, TIacExecutionSettings, TIacStackSource } from "../../models/iac-stack";
import { IacVariableCategory } from "../../models/iac-variable";
import {
  IAC_MAX_STACKS_PER_PROJECT,
  iacProjectLock,
  iacVariablesLock,
  TIacClock,
  TIacRunStore,
  TIacStackRef,
  TIacStackStore,
  TIacStores
} from "../dependencies";
import { endRun, findRunOrThrow, lockStack } from "../helpers/run-lifecycle";
import { TIacPermissionService, userIdOf } from "../permission/service";

type TProjectInput = { actor: TActorContext; projectId: string };
type TStackInput = TProjectInput & { stackId: string };

type TStackAttributes = {
  name: string;
  description: string;
  settings: Partial<TIacExecutionSettings>;
  source: Partial<TIacStackSource>;
};

export type TIacStackOverview = { stack: IacStack; latestRun: IacRun | null };

export type TIacStackService = {
  listStacks(input: TProjectInput): Promise<TIacStackOverview[]>;
  getStack(input: TStackInput): Promise<IacStack>;
  // Without a permission check, for a caller that has made its own. Null when the project has no such stack.
  findStackForProject(ref: TIacStackRef): Promise<IacStack | null>;
  createStack(input: TProjectInput & Pick<TStackAttributes, "name"> & Partial<TStackAttributes>): Promise<IacStack>;
  updateStack(input: TStackInput & Partial<TStackAttributes>): Promise<IacStack>;
  // Deletes the stack's state, runs and variables with it. Nothing the stack manages is destroyed.
  // `deletedStateVersion` is the version number of the state deleted with the stack, null when it had none.
  deleteStack(input: TStackInput): Promise<{ stack: IacStack; deletedStateVersion: number | null }>;
  lock(input: TStackInput & { reason: string }): Promise<IacStack>;
  unlock(input: TStackInput): Promise<IacStack>;
  // `endedRun` is the run that held the lock and was ended with it.
  forceUnlock(input: TStackInput): Promise<{ stack: IacStack; endedRun: IacRun | null }>;
};

export class IacStackService implements TIacStackService {
  constructor(
    private readonly stackStore: TIacStackStore,
    private readonly runStore: TIacRunStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly clock: TIacClock
  ) {}

  async listStacks({ actor, projectId }: TProjectInput): Promise<TIacStackOverview[]> {
    const permission = await this.assertCanRead(actor, projectId);
    const canReadRuns = permission.can({
      action: ProjectPermissionIacRunActions.Read,
      subject: ProjectPermissionSub.IacRuns
    });
    const [stacks, latestRuns] = await Promise.all([
      this.stackStore.listByProjectId(projectId),
      canReadRuns ? this.runStore.listLatestByProjectId(projectId) : []
    ]);
    const latestRunByStackId = new Map(latestRuns.map((run) => [run.stackId, run]));
    return stacks.map((stack) => ({
      stack: IacStackService.visibleTo(permission, stack),
      latestRun: latestRunByStackId.get(stack.id) ?? null
    }));
  }

  findStackForProject(ref: TIacStackRef): Promise<IacStack | null> {
    return this.stackStore.findById(ref, { readFrom: ReadFrom.Primary });
  }

  async getStack({ actor, projectId, stackId }: TStackInput): Promise<IacStack> {
    const permission = await this.assertCanRead(actor, projectId);
    // A miss on a replica can be a stack created a moment ago, so only the primary decides there is none.
    const stack =
      (await this.stackStore.findById({ projectId, stackId })) ??
      (await this.stackStore.findById({ projectId, stackId }, { readFrom: ReadFrom.Primary }));
    if (!stack) throw new EntityNotFoundError({ message: `Stack '${stackId}' not found` });
    return IacStackService.visibleTo(permission, stack);
  }

  private static visibleTo(permission: Awaited<ReturnType<IacStackService["assertCanRead"]>>, stack: IacStack) {
    const canReadSettings = permission.can({
      action: ProjectPermissionIacSettingsActions.Read,
      subject: ProjectPermissionSub.IacSettings
    });
    return canReadSettings ? stack : stack.withoutCustomEngine();
  }

  async createStack({
    actor,
    projectId,
    ...attributes
  }: Parameters<TIacStackService["createStack"]>[0]): Promise<IacStack> {
    await this.assertCanEdit(actor, projectId);
    const stack = IacStack.create({ projectId, ...attributes, now: this.clock.now() });

    return this.transactionRunner.run(async ({ stores }) => {
      // Two creates checked at once would otherwise both fit under the limit and together pass it.
      await stores.locks.acquire(iacProjectLock(projectId));
      if ((await stores.stackStore.countByProjectId(projectId)) >= IAC_MAX_STACKS_PER_PROJECT) {
        throw new QuotaExceededError({
          message: `A project can hold at most ${IAC_MAX_STACKS_PER_PROJECT} stacks`
        });
      }
      await stores.stackStore.insert(stack);
      return stack;
    });
  }

  async updateStack({
    actor,
    projectId,
    stackId,
    name,
    description,
    settings,
    source
  }: TStackInput & Partial<TStackAttributes>): Promise<IacStack> {
    await this.assertCanEdit(actor, projectId);
    if (name === undefined && description === undefined && !settings && !source) {
      throw new RuleViolationError({ message: "Nothing to update" });
    }

    return this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, { projectId, stackId });
      stack.describe({ name, description });
      if (settings) stack.configure(settings, source);
      else if (source) stack.setSource(source);
      await stores.stackStore.save(stack);
      return stack;
    });
  }

  async deleteStack({ actor, projectId, stackId }: TStackInput) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionIacSettingsActions.Edit,
      subject: ProjectPermissionSub.IacSettings
    });

    return this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, { projectId, stackId });
      stack.assertDeletable();
      // A run waiting for a gateway holds no lock yet, and a pull request plan never does.
      if ((await stores.runStore.countActive({ stackId })) > 0) {
        throw new StateConflictError({
          message:
            "The stack has runs that have not finished. Wait for them, or cancel them, before deleting the stack."
        });
      }
      // Deleting the stack deletes its variables, so it needs what deleting each of them would.
      await stores.locks.acquire(iacVariablesLock({ projectId, stackId }));
      const variables = await stores.variableStore.listByScope({ projectId, stackId });
      const needed = new Set(
        variables.map((variable) =>
          variable.category === IacVariableCategory.Environment
            ? ProjectPermissionIacVariableActions.ManageEnvironment
            : ProjectPermissionIacVariableActions.Delete
        )
      );
      needed.forEach((action) => permission.assert({ action, subject: ProjectPermissionSub.IacVariables }));
      const currentState = stack.currentStateVersionId
        ? await stores.stateVersionStore.findById({ projectId, stackId }, stack.currentStateVersionId)
        : null;
      // Deleting the stack deletes its state, so it needs what replacing that state would.
      if (currentState) {
        permission.assert({ action: ProjectPermissionIacStateActions.Import, subject: ProjectPermissionSub.IacState });
      }
      // Deleting the stack deletes its runs with their logs and plans, so it needs the most a run asks for.
      const { totalCount: runCount } = await stores.runStore.list({ projectId, stackId, limit: 1, offset: 0 });
      if (runCount > 0) {
        permission.assert({ action: ProjectPermissionIacRunActions.Apply, subject: ProjectPermissionSub.IacRuns });
      }
      await stores.stackStore.delete(stack);
      return { stack, deletedStateVersion: currentState?.version ?? null };
    });
  }

  async lock({ actor, projectId, stackId, reason }: TStackInput & { reason: string }): Promise<IacStack> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.Lock, subject: ProjectPermissionSub.IacState });
    const userId = userIdOf(actor);
    if (!userId) throw new RuleViolationError({ message: "Only a user can lock a stack" });

    return this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, { projectId, stackId });
      stack.lockByUser(userId, reason, this.clock.now());
      await stores.stackStore.save(stack);
      return stack;
    });
  }

  async unlock({ actor, projectId, stackId }: TStackInput): Promise<IacStack> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.Lock, subject: ProjectPermissionSub.IacState });
    const userId = userIdOf(actor);
    if (!userId) throw new RuleViolationError({ message: "Only a user can unlock a stack" });

    return this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, { projectId, stackId });
      stack.unlockByUser(userId);
      await stores.stackStore.save(stack);
      return stack;
    });
  }

  async forceUnlock({ actor, projectId, stackId }: TStackInput): Promise<{ stack: IacStack; endedRun: IacRun | null }> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.ForceUnlock, subject: ProjectPermissionSub.IacState });

    return this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, { projectId, stackId });
      const now = this.clock.now();
      const { runId } = stack.forceUnlock();
      await stores.stackStore.save(stack);
      if (!runId) return { stack, endedRun: null };

      const run = await findRunOrThrow(stores, { projectId, stackId }, runId).catch((error) => {
        if (error instanceof EntityNotFoundError) return null;
        throw error;
      });
      if (!run) return { stack, endedRun: null };
      run.fail("The stack was force-unlocked while this run held the lock", now);
      await endRun(stores, { stack, run, now, jobOutcome: "fail" });
      return { stack, endedRun: run };
    });
  }

  // Runs, state and variables are reached through their stack, so reading any of them is enough to see the stacks.
  private async assertCanRead(actor: TActorContext, projectId: string) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    const canReachAStack =
      permission.can({ action: ProjectPermissionIacRunActions.Read, subject: ProjectPermissionSub.IacRuns }) ||
      permission.can({ action: ProjectPermissionIacStateActions.Read, subject: ProjectPermissionSub.IacState }) ||
      permission.can({ action: ProjectPermissionIacVariableActions.Read, subject: ProjectPermissionSub.IacVariables });
    if (!canReachAStack) {
      permission.assert({
        action: ProjectPermissionIacSettingsActions.Read,
        subject: ProjectPermissionSub.IacSettings
      });
    }
    return permission;
  }

  private async assertCanEdit(actor: TActorContext, projectId: string): Promise<void> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });
  }
}
