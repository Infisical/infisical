import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ProjectPermissionIacStateActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacStateDocument, TIacStateOutput, TIacStateResource } from "../../models/iac-state-document";
import { IacStateVersion } from "../../models/iac-state-version";
import { TIacCipher, TIacClock, TIacStateVersionStore, TIacStores, TIacWorkspaceStore } from "../dependencies";
import { TIacPermissionService } from "../permission/service";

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
  // Writes the old version's content as a new version, so history is never rewritten.
};

export class IacStateService implements TIacStateService {
  constructor(
    private readonly workspaceStore: TIacWorkspaceStore,
    private readonly stateVersionStore: TIacStateVersionStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly cipher: TIacCipher,
    private readonly clock: TIacClock
  ) {}

  async listVersions({ actor, projectId, limit, offset }: TProjectInput & { limit: number; offset: number }) {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    const [page, workspace] = await Promise.all([
      this.stateVersionStore.list({ projectId, limit, offset }),
      this.workspaceStore.findByProjectId(projectId)
    ]);
    return { ...page, currentStateVersionId: workspace?.currentStateVersionId ?? null };
  }

  async getCurrent({ actor, projectId }: TProjectInput): Promise<TIacStateSummary | null> {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    const workspace = await this.workspaceStore.findByProjectId(projectId);
    if (!workspace?.currentStateVersionId) return null;
    return this.summarize(projectId, workspace.currentStateVersionId);
  }

  async getVersion({ actor, projectId, stateVersionId }: TVersionInput): Promise<TIacStateSummary> {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    return this.summarize(projectId, stateVersionId);
  }

  async getRawState({ actor, projectId, stateVersionId }: TVersionInput) {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.ReadRaw);
    return this.load(projectId, stateVersionId);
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
    return { version, state: await this.cipher.decrypt(projectId, encrypted) };
  }

  private async summarize(projectId: string, stateVersionId: string): Promise<TIacStateSummary> {
    const { version, state } = await this.load(projectId, stateVersionId);
    const document = IacStateDocument.parse(state);
    return { version, resources: document.listResources(), outputs: document.listOutputs() };
  }
}
