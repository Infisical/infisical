import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  ProjectPermissionIacSettingsActions,
  ProjectPermissionIacStateActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { IacProjectSettings, TIacExecutionSettings } from "../../models/iac-project-settings";
import { IacRun } from "../../models/iac-run";
import { TIacClock, TIacStores, TIacProjectSettingsStore } from "../dependencies";
import { endRun, findRunOrThrow, lockOrCreateProjectSettings } from "../helpers/run-lifecycle";
import { TIacPermissionService, userIdOf } from "../permission/service";

type TProjectInput = { actor: TActorContext; projectId: string };

export type TIacProjectSettingsService = {
  getProjectSettings(input: TProjectInput): Promise<IacProjectSettings>;
  updateProjectSettings(
    input: TProjectInput & {
      settings?: Partial<TIacExecutionSettings>;
      executor?: { gatewayId: string | null; gatewayPoolId: string | null };
    }
  ): Promise<IacProjectSettings>;
  lock(input: TProjectInput & { reason: string }): Promise<IacProjectSettings>;
  unlock(input: TProjectInput): Promise<IacProjectSettings>;
  // `endedRun` is the run that held the lock and was ended with it.
  forceUnlock(input: TProjectInput): Promise<{ projectSettings: IacProjectSettings; endedRun: IacRun | null }>;
};

export class IacProjectSettingsService implements TIacProjectSettingsService {
  constructor(
    private readonly projectSettingsStore: TIacProjectSettingsStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly clock: TIacClock
  ) {}

  // A project with no stored settings reads as the defaults; the first write stores them.
  async getProjectSettings({ actor, projectId }: TProjectInput): Promise<IacProjectSettings> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Read, subject: ProjectPermissionSub.IacSettings });

    // A miss on a replica can be a first save that has not replicated yet, so only the primary decides there is none.
    const existing =
      (await this.projectSettingsStore.findByProjectId(projectId)) ??
      (await this.projectSettingsStore.findByProjectId(projectId, { readFrom: ReadFrom.Primary }));
    return existing ?? IacProjectSettings.create({ projectId, orgId: permission.project.orgId });
  }

  async updateProjectSettings({
    actor,
    projectId,
    settings,
    executor
  }: Parameters<TIacProjectSettingsService["updateProjectSettings"]>[0]): Promise<IacProjectSettings> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });
    if (!settings && !executor) throw new RuleViolationError({ message: "Nothing to update" });

    return this.transactionRunner.run(async ({ stores }) => {
      const projectSettings = await lockOrCreateProjectSettings(stores, { projectId, orgId: permission.project.orgId });
      if (settings) projectSettings.configure(settings);
      if (executor) projectSettings.setExecutor(executor);
      await stores.projectSettingsStore.save(projectSettings);
      return projectSettings;
    });
  }

  async lock({ actor, projectId, reason }: TProjectInput & { reason: string }): Promise<IacProjectSettings> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.Lock, subject: ProjectPermissionSub.IacState });
    const userId = userIdOf(actor);
    if (!userId) throw new RuleViolationError({ message: "Only a user can lock a project" });

    return this.transactionRunner.run(async ({ stores }) => {
      const projectSettings = await lockOrCreateProjectSettings(stores, { projectId, orgId: permission.project.orgId });
      projectSettings.lockByUser(userId, reason, this.clock.now());
      await stores.projectSettingsStore.save(projectSettings);
      return projectSettings;
    });
  }

  async unlock({ actor, projectId }: TProjectInput): Promise<IacProjectSettings> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.Lock, subject: ProjectPermissionSub.IacState });
    const userId = userIdOf(actor);
    if (!userId) throw new RuleViolationError({ message: "Only a user can unlock a project" });

    return this.transactionRunner.run(async ({ stores }) => {
      const projectSettings = await lockOrCreateProjectSettings(stores, { projectId, orgId: permission.project.orgId });
      projectSettings.unlockByUser(userId);
      await stores.projectSettingsStore.save(projectSettings);
      return projectSettings;
    });
  }

  async forceUnlock({
    actor,
    projectId
  }: TProjectInput): Promise<{ projectSettings: IacProjectSettings; endedRun: IacRun | null }> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.ForceUnlock, subject: ProjectPermissionSub.IacState });

    return this.transactionRunner.run(async ({ stores }) => {
      const projectSettings = await lockOrCreateProjectSettings(stores, { projectId, orgId: permission.project.orgId });
      const now = this.clock.now();
      const { runId } = projectSettings.forceUnlock();
      await stores.projectSettingsStore.save(projectSettings);
      if (!runId) return { projectSettings, endedRun: null };

      const run = await findRunOrThrow(stores, projectId, runId).catch((error) => {
        if (error instanceof EntityNotFoundError) return null;
        throw error;
      });
      if (!run) return { projectSettings, endedRun: null };
      run.fail("The project was force-unlocked while this run held the lock", now);
      await endRun(stores, { projectSettings, run, now, jobOutcome: "fail" });
      return { projectSettings, endedRun: run };
    });
  }
}
