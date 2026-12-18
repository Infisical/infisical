import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionIacStateActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacStateDocument } from "../../models/iac-state-document";
import { IacStateSummary, TIacStateOutput, TIacStateResource } from "../../models/iac-state-summary";
import { IacStateVersion } from "../../models/iac-state-version";
import {
  TIacClock,
  TIacStackRef,
  TIacStackStore,
  TIacStateVersionStore,
  TIacStores,
  TIacVariableStore
} from "../dependencies";
import { decryptWithProjectKey, encryptWithProjectKey } from "../helpers/project-cipher";
import { lockStack } from "../helpers/run-lifecycle";
import { collectSensitiveVariableValues } from "../helpers/sensitive-values";
import { TIacPermissionService, userIdOf } from "../permission/service";

type TProjectInput = { actor: TActorContext; projectId: string; stackId: string };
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
  // Resources and outputs without attribute values or sensitive outputs. Null when the stack has no state yet.
  getCurrent(input: TProjectInput): Promise<TIacStateSummary | null>;
  getVersion(input: TVersionInput): Promise<TIacStateSummary>;
  getRawState(input: TVersionInput): Promise<{ version: IacStateVersion; state: Buffer }>;
  // Makes an uploaded state file the stack's current state, as a new version. Earlier versions are kept.
  importState(input: TProjectInput & { state: Buffer }): Promise<{
    version: IacStateVersion;
    stackName: string;
    replacedStateVersionId: string | null;
    replacedVersion: number | null;
  }>;
};

export class IacStateService implements TIacStateService {
  constructor(
    private readonly stackStore: TIacStackStore,
    private readonly stateVersionStore: TIacStateVersionStore,
    private readonly variableStore: TIacVariableStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly clock: TIacClock
  ) {}

  async listVersions({ actor, projectId, stackId, limit, offset }: TProjectInput & { limit: number; offset: number }) {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    const [page, stack] = await Promise.all([
      this.stateVersionStore.list({ projectId, stackId, limit, offset }),
      this.findStack({ projectId, stackId })
    ]);
    return { ...page, currentStateVersionId: stack.currentStateVersionId };
  }

  async getCurrent({ actor, projectId, stackId }: TProjectInput): Promise<TIacStateSummary | null> {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    const stack = await this.findStack({ projectId, stackId });
    if (!stack.currentStateVersionId) return null;
    return this.summarize({ projectId, stackId }, stack.currentStateVersionId);
  }

  async getVersion({ actor, projectId, stackId, stateVersionId }: TVersionInput): Promise<TIacStateSummary> {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.Read);
    return this.summarize({ projectId, stackId }, stateVersionId);
  }

  async getRawState({ actor, projectId, stackId, stateVersionId }: TVersionInput) {
    await this.assertCan(actor, projectId, ProjectPermissionIacStateActions.ReadRaw);
    return this.load({ projectId, stackId }, stateVersionId);
  }

  async importState({ actor, projectId, stackId, state }: TProjectInput & { state: Buffer }) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacStateActions.Import, subject: ProjectPermissionSub.IacState });
    const ref = { projectId, stackId };
    await this.findStack(ref);
    const secrets = await collectSensitiveVariableValues(this.variableStore, this.kmsDataKeyService, ref);
    const document = IacStateDocument.readForStorage(state, { importing: true, secrets });
    const [encryptedState, encryptedSummary] = await Promise.all([
      encryptWithProjectKey(this.kmsDataKeyService, projectId, state),
      encryptWithProjectKey(this.kmsDataKeyService, projectId, document.summary.serialize())
    ]);

    return this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, ref);
      const currentId = stack.currentStateVersionId;
      const current = currentId ? await stores.stateVersionStore.findById(ref, currentId) : null;
      if (current?.checksum === document.checksum) {
        throw new StateConflictError({ message: "This file is already the stack's current state" });
      }
      const userId = userIdOf(actor);
      const version = IacStateVersion.create({
        projectId,
        stackId,
        previousVersion: await stores.stateVersionStore.findLatestVersionNumber(stackId),
        runId: null,
        createdByUserId: userId,
        checksum: document.checksum,
        lineage: document.lineage,
        resourceCount: document.resourceCount,
        sizeBytes: document.sizeBytes,
        now: this.clock.now()
      });
      stack.recordImportedState({ userId, stateVersionId: version.id });
      await stores.stateVersionStore.insert(version, { state: encryptedState, summary: encryptedSummary });
      await stores.stackStore.save(stack);
      return {
        version,
        stackName: stack.name,
        replacedStateVersionId: currentId,
        replacedVersion: current?.version ?? null
      };
    });
  }

  private async assertCan(actor: TActorContext, projectId: string, action: ProjectPermissionIacStateActions) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action, subject: ProjectPermissionSub.IacState });
  }

  // A miss on a replica can be a stack created a moment ago, so only the primary decides there is none.
  private async findStack(ref: TIacStackRef) {
    const stack =
      (await this.stackStore.findById(ref)) ?? (await this.stackStore.findById(ref, { readFrom: ReadFrom.Primary }));
    if (!stack) throw new EntityNotFoundError({ message: `Stack '${ref.stackId}' not found` });
    return stack;
  }

  private async load(ref: TIacStackRef, stateVersionId: string) {
    const { projectId } = ref;
    const version = await this.stateVersionStore.findById(ref, stateVersionId);
    const encrypted = version && (await this.stateVersionStore.findEncryptedState(version.id));
    if (!version || !encrypted) {
      throw new EntityNotFoundError({ message: `State version '${stateVersionId}' not found` });
    }
    return { version, state: await decryptWithProjectKey(this.kmsDataKeyService, projectId, encrypted) };
  }

  private async summarize(ref: TIacStackRef, stateVersionId: string): Promise<TIacStateSummary> {
    const { projectId } = ref;
    const version = await this.stateVersionStore.findById(ref, stateVersionId);
    const encryptedSummary = version && (await this.stateVersionStore.findEncryptedSummary(version.id));
    if (!version || !encryptedSummary) {
      throw new EntityNotFoundError({ message: `State version '${stateVersionId}' not found` });
    }
    const [summary, sensitiveValues] = await Promise.all([
      decryptWithProjectKey(this.kmsDataKeyService, projectId, encryptedSummary).then((raw) =>
        IacStateSummary.parse(raw)
      ),
      collectSensitiveVariableValues(this.variableStore, this.kmsDataKeyService, ref)
    ]);
    return {
      version,
      resources: summary.listResources(sensitiveValues),
      outputs: summary.listOutputs(sensitiveValues)
    };
  }
}
