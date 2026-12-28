import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ProjectPermissionIacSettingsActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacProjectSettings } from "../../models/iac-project-settings";
import { TIacProjectSettingsStore, TIacStores } from "../dependencies";
import { lockOrCreateProjectSettings } from "../helpers/run-lifecycle";
import { TIacPermissionService } from "../permission/service";

type TProjectInput = { actor: TActorContext; projectId: string };

export type TIacProjectSettingsService = {
  getProjectSettings(input: TProjectInput): Promise<IacProjectSettings>;
  setExecutor(
    input: TProjectInput & { executor: { gatewayId: string | null; gatewayPoolId: string | null } }
  ): Promise<IacProjectSettings>;
};

export class IacProjectSettingsService implements TIacProjectSettingsService {
  constructor(
    private readonly projectSettingsStore: TIacProjectSettingsStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService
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

  async setExecutor({
    actor,
    projectId,
    executor
  }: Parameters<TIacProjectSettingsService["setExecutor"]>[0]): Promise<IacProjectSettings> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });

    return this.transactionRunner.run(async ({ stores }) => {
      const projectSettings = await lockOrCreateProjectSettings(stores, { projectId, orgId: permission.project.orgId });
      projectSettings.setExecutor(executor);
      await stores.projectSettingsStore.save(projectSettings);
      return projectSettings;
    });
  }
}
