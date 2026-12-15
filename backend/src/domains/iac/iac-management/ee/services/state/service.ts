import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionIacStateActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacProjectSettings } from "../../models/iac-project-settings";
import { IacStateDocument } from "../../models/iac-state-document";
import { IacStateSummary, TIacStateOutput, TIacStateResource } from "../../models/iac-state-summary";
import { IacStateVersion } from "../../models/iac-state-version";
import {
  iacProjectLock,
  TIacClock,
  TIacStateVersionStore,
  TIacStores,
  TIacVariableStore,
  TIacProjectSettingsStore
} from "../dependencies";
import { decryptWithProjectKey, encryptWithProjectKey } from "../helpers/project-cipher";
import { collectSensitiveVariableValues } from "../helpers/sensitive-values";
import { TIacPermissionService, userIdOf } from "../permission/service";

type TProjectInput = { actor: TActorContext; projectId: string };
type TVersionInput = TProjectInput & { stateVersionId: string };

export type TIacStateSummary = {
  version: IacStateVersion;
  resources: TIacStateResource[];
  outputs: TIacStateOutput[];
};

export type TIacStateService = {
  listVersions(
    input: TProjectInput & { limit: number; offset: number }
  ): Promise<{ versions: IacStateVersion[]; totalCount: number; currentStateVersionId: string | null }>;
  // Resources and outputs without attribute values or sensitive outputs. Null when the project has no state yet.
  getCurrent(input: TProjectInput): Promise<TIacStateSummary | null>;
  getVersion(input: TVersionInput): Promise<TIacStateSummary>;
  getRawState(input: TVersionInput): Promise<{ version: IacStateVersion; state: Buffer }>;
  // Makes an uploaded state file the project's current state, as a new version. Earlier versions are kept.
  importState(
    input: TProjectInput & { state: Buffer }
  ): Promise<{ version: IacStateVersion; replacedStateVersionId: string | null; replacedVersion: number | null }>;
};

export class IacStateService implements TIacStateService {
  constructor(
    private readonly projectSettingsStore: TIacProjectSettingsStore,
    private readonly stateVersionStore: TIacStateVersionStore,
    private readonly variableStore: TIacVariableStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly clock: TIacClock
  ) {}

  async listVersions({ actor, projectId, limit, offset }: TProjectInput & { limit: number; offset: number }) {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    const [page, projectSettings] = await Promise.all([
      this.stateVersionStore.list({ projectId, limit, offset }),
      this.projectSettingsStore.findByProjectId(projectId)
    ]);
    return { ...page, currentStateVersionId: projectSettings?.currentStateVersionId ?? null };
  }

  async getCurrent({ actor, projectId }: TProjectInput): Promise<TIacStateSummary | null> {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    const projectSettings = await this.projectSettingsStore.findByProjectId(projectId);
    if (!projectSettings?.currentStateVersionId) return null;
    return this.summarize(projectId, projectSettings.currentStateVersionId);
  }

  async getVersion({ actor, projectId, stateVersionId }: TVersionInput): Promise<TIacStateSummary> {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    return this.summarize(projectId, stateVersionId);
  }

  async getRawState({ actor, projectId, stateVersionId }: TVersionInput) {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.ReadRaw);
    return this.load(projectId, stateVersionId);
  }

  async importState({ actor, projectId, state }: TProjectInput & { state: Buffer }) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.Import, subject: ProjectPermissionSub.IacState });
    const secrets = await collectSensitiveVariableValues(this.variableStore, this.kmsDataKeyService, projectId);
    const document = IacStateDocument.readForStorage(state, { importing: true, secrets });
    const [encryptedState, encryptedSummary] = await Promise.all([
      encryptWithProjectKey(this.kmsDataKeyService, projectId, state),
      encryptWithProjectKey(this.kmsDataKeyService, projectId, document.summary.serialize())
    ]);

    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.acquire(iacProjectLock(projectId));
      let projectSettings = await stores.projectSettingsStore.findByProjectId(projectId);
      // Settings are created the first time someone opens the project, which a migration script may never do.
      if (!projectSettings) {
        projectSettings = IacProjectSettings.create({ projectId, orgId: permission.project.orgId });
        await stores.projectSettingsStore.insert(projectSettings);
      }
      const currentId = projectSettings.currentStateVersionId;
      const current = currentId ? await stores.stateVersionStore.findById(projectId, currentId) : null;
      if (current?.checksum === document.checksum) {
        throw new StateConflictError({ message: "This file is already the project's current state" });
      }
      const userId = userIdOf(actor);
      const version = IacStateVersion.create({
        projectId,
        previousVersion: await stores.stateVersionStore.findLatestVersionNumber(projectId),
        runId: null,
        createdByUserId: userId,
        checksum: document.checksum,
        lineage: document.lineage,
        resourceCount: document.resourceCount,
        sizeBytes: document.sizeBytes,
        now: this.clock.now()
      });
      projectSettings.recordImportedState({ userId, stateVersionId: version.id });
      await stores.stateVersionStore.insert(version, { state: encryptedState, summary: encryptedSummary });
      await stores.projectSettingsStore.save(projectSettings);
      return { version, replacedStateVersionId: currentId, replacedVersion: current?.version ?? null };
    });
  }

  private async assertCan(actor: TActorContext, projectId: string, action: ProjectPermissionIacStateActions) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action, subject: ProjectPermissionSub.IacState });
  }

  private async load(projectId: string, stateVersionId: string) {
    const version = await this.stateVersionStore.findById(projectId, stateVersionId);
    const encrypted = version && (await this.stateVersionStore.findEncryptedState(version.id));
    if (!version || !encrypted) {
      throw new EntityNotFoundError({ message: `State version '${stateVersionId}' not found` });
    }
    return { version, state: await decryptWithProjectKey(this.kmsDataKeyService, projectId, encrypted) };
  }

  private async summarize(projectId: string, stateVersionId: string): Promise<TIacStateSummary> {
    const version = await this.stateVersionStore.findById(projectId, stateVersionId);
    const encryptedSummary = version && (await this.stateVersionStore.findEncryptedSummary(version.id));
    if (!version || !encryptedSummary) {
      throw new EntityNotFoundError({ message: `State version '${stateVersionId}' not found` });
    }
    const [summary, sensitiveValues] = await Promise.all([
      decryptWithProjectKey(this.kmsDataKeyService, projectId, encryptedSummary).then((raw) =>
        IacStateSummary.parse(raw)
      ),
      collectSensitiveVariableValues(this.variableStore, this.kmsDataKeyService, projectId)
    ]);
    return {
      version,
      resources: summary.listResources(sensitiveValues),
      outputs: summary.listOutputs(sensitiveValues)
    };
  }
}
