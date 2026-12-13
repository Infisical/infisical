import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  ProjectPermissionIacSettingsActions,
  ProjectPermissionIacStateActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { IacRun } from "../../models/iac-run";
import { IacWorkspace, TIacExecutionSettings } from "../../models/iac-workspace";
import { iacProjectLock, TIacClock, TIacStores, TIacWorkspaceStore } from "../dependencies";
import { endRun, findRunOrThrow, lockWorkspace } from "../helpers/run-lifecycle";
import { TIacPermissionService, userIdOf } from "../permission/service";

type TProjectInput = { actor: TActorContext; projectId: string };

export type TIacWorkspaceService = {
  getWorkspace(input: TProjectInput): Promise<IacWorkspace>;
  updateWorkspace(
    input: TProjectInput & {
      settings?: Partial<TIacExecutionSettings>;
      executor?: { gatewayId: string | null; gatewayPoolId: string | null };
    }
  ): Promise<IacWorkspace>;
  lock(input: TProjectInput & { reason: string }): Promise<IacWorkspace>;
  unlock(input: TProjectInput): Promise<IacWorkspace>;
  // `endedRun` is the run that held the lock and was ended with it.
  forceUnlock(input: TProjectInput): Promise<{ workspace: IacWorkspace; endedRun: IacRun | null }>;
};

export class IacWorkspaceService implements TIacWorkspaceService {
  constructor(
    private readonly workspaceStore: TIacWorkspaceStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly clock: TIacClock
  ) {}

  // A project gets its workspace the first time anyone opens it, so creating a project needs no IaC step.
  async getWorkspace({ actor, projectId }: TProjectInput): Promise<IacWorkspace> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Read, subject: ProjectPermissionSub.IacSettings });

    const existing = await this.workspaceStore.findByProjectId(projectId);
    if (existing) return existing;
    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.acquire(iacProjectLock(projectId));
      const raced = await stores.workspaceStore.findByProjectId(projectId);
      if (raced) return raced;
      const workspace = IacWorkspace.create({ projectId, orgId: permission.project.orgId });
      await stores.workspaceStore.insert(workspace);
      return workspace;
    });
  }

  async updateWorkspace({
    actor,
    projectId,
    settings,
    executor
  }: Parameters<TIacWorkspaceService["updateWorkspace"]>[0]): Promise<IacWorkspace> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });
    if (!settings && !executor) throw new RuleViolationError({ message: "Nothing to update" });
    await this.getWorkspace({ actor, projectId });

    return this.transactionRunner.run(async ({ stores }) => {
      const workspace = await lockWorkspace(stores, projectId);
      if (settings) workspace.configure(settings);
      if (executor) workspace.setExecutor(executor);
      await stores.workspaceStore.save(workspace);
      return workspace;
    });
  }

  async lock({ actor, projectId, reason }: TProjectInput & { reason: string }): Promise<IacWorkspace> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.Lock, subject: ProjectPermissionSub.IacState });
    const userId = userIdOf(actor);
    if (!userId) throw new RuleViolationError({ message: "Only a user can lock a project" });

    return this.transactionRunner.run(async ({ stores }) => {
      const workspace = await lockWorkspace(stores, projectId);
      workspace.lockByUser(userId, reason, this.clock.now());
      await stores.workspaceStore.save(workspace);
      return workspace;
    });
  }

  async unlock({ actor, projectId }: TProjectInput): Promise<IacWorkspace> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.Lock, subject: ProjectPermissionSub.IacState });
    const userId = userIdOf(actor);
    if (!userId) throw new RuleViolationError({ message: "Only a user can unlock a project" });

    return this.transactionRunner.run(async ({ stores }) => {
      const workspace = await lockWorkspace(stores, projectId);
      workspace.unlockByUser(userId);
      await stores.workspaceStore.save(workspace);
      return workspace;
    });
  }

  async forceUnlock({
    actor,
    projectId
  }: TProjectInput): Promise<{ workspace: IacWorkspace; endedRun: IacRun | null }> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.ForceUnlock, subject: ProjectPermissionSub.IacState });

    return this.transactionRunner.run(async ({ stores }) => {
      const workspace = await lockWorkspace(stores, projectId);
      const now = this.clock.now();
      const { runId } = workspace.forceUnlock();
      await stores.workspaceStore.save(workspace);
      if (!runId) return { workspace, endedRun: null };

      const run = await findRunOrThrow(stores, projectId, runId).catch((error) => {
        if (error instanceof EntityNotFoundError) return null;
        throw error;
      });
      if (!run) return { workspace, endedRun: null };
      run.fail("The project was force-unlocked while this run held the lock", now);
      await endRun(stores, { workspace, run, now, jobOutcome: "fail" });
      return { workspace, endedRun: run };
    });
  }
}
