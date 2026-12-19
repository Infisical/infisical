import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ProjectPermissionIacSettingsActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacCloudCredential } from "../../models/iac-cloud-credential";
import { iacCloudCredentialLock, TIacCloudCredentialStore, TIacStackStore, TIacStores } from "../dependencies";
import { TIacPermissionService } from "../permission/service";

// `stackId` null is the project's credential, which every stack uses unless it sets its own.
type TScopeInput = { actor: TActorContext; projectId: string; stackId: string | null };

type TCredentialSettings = {
  appConnectionId: string;
  planAppConnectionId: string | null;
  region: string;
  sessionDurationSeconds: number;
};

export type TIacCloudCredentialService = {
  findCredential(input: TScopeInput): Promise<IacCloudCredential | null>;
  // Refuses whoever may not save and settings that could never be saved, for a caller that reaches AWS before saving.
  authorizeSave(input: TScopeInput & TCredentialSettings): Promise<void>;
  // Saves the settings. The cloud is never called from here: the caller checks the connections can be used first.
  saveCredential(input: TScopeInput & TCredentialSettings): Promise<IacCloudCredential>;
  deleteCredential(input: TScopeInput): Promise<IacCloudCredential>;
};

const notConfigured = (stackId: string | null) =>
  new EntityNotFoundError({
    message: `This ${stackId ? "stack" : "project"} has no AWS credentials of its own to remove`
  });

export class IacCloudCredentialService implements TIacCloudCredentialService {
  constructor(
    private readonly cloudCredentialStore: TIacCloudCredentialStore,
    private readonly stackStore: TIacStackStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService
  ) {}

  async findCredential({ actor, projectId, stackId }: TScopeInput): Promise<IacCloudCredential | null> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Read, subject: ProjectPermissionSub.IacSettings });
    if (stackId) {
      const stack =
        (await this.stackStore.findById({ projectId, stackId })) ??
        (await this.stackStore.findById({ projectId, stackId }, { readFrom: ReadFrom.Primary }));
      if (!stack) throw new EntityNotFoundError({ message: `Stack '${stackId}' not found` });
    }
    const scope = { projectId, stackId };
    return (
      (await this.cloudCredentialStore.findByScope(scope)) ??
      this.cloudCredentialStore.findByScope(scope, { readFrom: ReadFrom.Primary })
    );
  }

  async authorizeSave({ actor, projectId, stackId, ...settings }: TScopeInput & TCredentialSettings): Promise<void> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });
    if (stackId && !(await this.stackStore.findById({ projectId, stackId }, { readFrom: ReadFrom.Primary }))) {
      throw new EntityNotFoundError({ message: `Stack '${stackId}' not found` });
    }
    IacCloudCredential.create({ projectId, stackId, ...settings });
  }

  async saveCredential({
    actor,
    projectId,
    stackId,
    ...settings
  }: TScopeInput & TCredentialSettings): Promise<IacCloudCredential> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });

    return this.transactionRunner.run(async ({ stores }) => {
      const scope = { projectId, stackId };
      // Two first saves at once would otherwise both insert.
      await stores.locks.acquire(iacCloudCredentialLock(scope));
      if (stackId && !(await stores.stackStore.findById({ projectId, stackId }))) {
        throw new EntityNotFoundError({ message: `Stack '${stackId}' not found` });
      }
      const current = await stores.cloudCredentialStore.findByScope(scope);
      if (!current) {
        const credential = IacCloudCredential.create({ ...scope, ...settings });
        await stores.cloudCredentialStore.insert(credential);
        return credential;
      }
      current.update(settings);
      await stores.cloudCredentialStore.save(current);
      return current;
    });
  }

  async deleteCredential({ actor, projectId, stackId }: TScopeInput): Promise<IacCloudCredential> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });

    return this.transactionRunner.run(async ({ stores }) => {
      const scope = { projectId, stackId };
      await stores.locks.acquire(iacCloudCredentialLock(scope));
      const credential = await stores.cloudCredentialStore.findByScope(scope);
      if (!credential) throw notConfigured(stackId);
      await stores.cloudCredentialStore.delete(credential);
      return credential;
    });
  }
}
