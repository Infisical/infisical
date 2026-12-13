import { createHmac, timingSafeEqual } from "node:crypto";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ProjectPermissionIacSettingsActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacRun, IacRunKind, IacRunTrigger } from "../../models/iac-run";
import { IacVcsConnection, TIacVcsEvent } from "../../models/iac-vcs-connection";
import {
  IAC_MAX_PROJECTS_PER_REPOSITORY,
  iacProjectLock,
  TIacRunStore,
  TIacStores,
  TIacVcsConnectionStore
} from "../dependencies";
import { TIacPermissionService } from "../permission/service";
import { TIacRunService } from "../run/service";

type TProjectInput = { actor: TActorContext; projectId: string };

type TVcsSettings = {
  appConnectionId: string;
  repository: string;
  branch: string;
  triggerPaths: string[];
  speculativePlansEnabled: boolean;
  postPlanComments: boolean;
};

export type TIacVcsConnectionService = {
  findConnection(input: TProjectInput): Promise<IacVcsConnection | null>;
  // Saves the settings. The repository is never called from here: the caller checks it can be read first.
  saveConnection(input: TProjectInput & TVcsSettings): Promise<IacVcsConnection>;
  deleteConnection(input: TProjectInput): Promise<IacVcsConnection>;
  // Without a permission check, for the caller that fetches source and reports run outcomes.
  findConnectionForProject(projectId: string): Promise<IacVcsConnection | null>;
  // Checks the signature against the GitHub App's webhook secret, then starts the run the event calls for in every
  // project that tracks the repository through the installation the event came from.
  receiveWebhook(input: {
    webhookSecret: string;
    signature: string | undefined;
    rawBody: Buffer;
    // Built from the body only after the signature is checked.
    toEvent: () => TIacVcsEvent | null;
    // Whether the connection's app connection stands for this installation now. An app that was reinstalled has a new
    // installation, so this is asked at delivery instead of remembered from when the repository was connected.
    usesInstallation: (connection: IacVcsConnection, installationId: string) => Promise<boolean>;
    // Whether the pushed commit is still the head of its branch, asked of the provider.
    isBranchHead: (connection: IacVcsConnection, push: { branch: string; commitSha: string }) => Promise<boolean>;
  }): Promise<IacRun[]>;
};

export class IacVcsConnectionService implements TIacVcsConnectionService {
  constructor(
    private readonly vcsConnectionStore: TIacVcsConnectionStore,
    private readonly runStore: TIacRunStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly runService: TIacRunService
  ) {}

  async findConnection({ actor, projectId }: TProjectInput): Promise<IacVcsConnection | null> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Read, subject: ProjectPermissionSub.IacSettings });
    return this.vcsConnectionStore.findByProjectId(projectId);
  }

  async saveConnection({ actor, projectId, ...settings }: TProjectInput & TVcsSettings): Promise<IacVcsConnection> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });

    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.acquire(iacProjectLock(projectId));
      const current = await stores.vcsConnectionStore.findByProjectId(projectId);
      if (!current?.tracks(settings.repository)) {
        const tracking = await stores.vcsConnectionStore.countByRepository(settings.repository);
        if (tracking >= IAC_MAX_PROJECTS_PER_REPOSITORY) {
          throw new RuleViolationError({
            message: `${IAC_MAX_PROJECTS_PER_REPOSITORY} projects already track this repository, which is the most one repository can start runs in. Disconnect it from a project that no longer needs it, then connect it here.`
          });
        }
      }
      if (!current) {
        const connection = IacVcsConnection.create({ projectId, ...settings });
        await stores.vcsConnectionStore.insert(connection);
        return connection;
      }
      current.update(settings);
      await stores.vcsConnectionStore.save(current);
      return current;
    });
  }

  async deleteConnection({ actor, projectId }: TProjectInput): Promise<IacVcsConnection> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });
    const connection = await this.vcsConnectionStore.findByProjectId(projectId);
    if (!connection) throw new EntityNotFoundError({ message: "This project has no repository connected" });
    await this.vcsConnectionStore.delete(connection);
    return connection;
  }

  findConnectionForProject(projectId: string): Promise<IacVcsConnection | null> {
    return this.vcsConnectionStore.findByProjectId(projectId);
  }

  async receiveWebhook({
    webhookSecret,
    signature,
    rawBody,
    toEvent,
    usesInstallation,
    isBranchHead
  }: Parameters<TIacVcsConnectionService["receiveWebhook"]>[0]): Promise<IacRun[]> {
    const refusal = new AuthenticationRefusedError({ message: "Invalid webhook signature" });
    if (!webhookSecret || !signature) throw refusal;
    const expected = Buffer.from(`sha256=${createHmac("sha256", webhookSecret).update(rawBody).digest("hex")}`);
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw refusal;

    const event = toEvent();
    if (!event) return [];
    const connections = await this.vcsConnectionStore.findByRepository(event.repository);
    const runs: IacRun[] = [];
    const failures: unknown[] = [];
    for (const connection of connections) {
      try {
        // eslint-disable-next-line no-await-in-loop -- each project asks the provider and takes its own project lock
        const run = (await usesInstallation(connection, event.installationId))
          ? // eslint-disable-next-line no-await-in-loop -- as above
            await this.startRunFor(connection, event, isBranchHead)
          : null;
        if (run) runs.push(run);
      } catch (error) {
        // One project's failure must not keep the event from the others that track the repository.
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
    return runs;
  }

  private async startRunFor(
    connection: IacVcsConnection,
    event: TIacVcsEvent,
    isBranchHead: Parameters<TIacVcsConnectionService["receiveWebhook"]>[0]["isBranchHead"]
  ): Promise<IacRun | null> {
    if (event.kind === "push") {
      if (!connection.matchesPush(event)) return null;
      // Deliveries can arrive out of order or be redelivered. Applying an older commit after a newer one would
      // roll the infrastructure back, so only the branch's current head runs.
      if (!(await isBranchHead(connection, event))) return null;
      return this.queueOnce({
        projectId: connection.projectId,
        kind: IacRunKind.PlanAndApply,
        trigger: IacRunTrigger.VcsPush,
        message: event.message.split("\n")[0].slice(0, 512),
        branch: event.branch,
        commitSha: event.commitSha
      });
    }
    if (!connection.matchesPullRequest(event)) return null;
    return this.queueOnce({
      projectId: connection.projectId,
      kind: IacRunKind.Speculative,
      trigger: IacRunTrigger.PullRequest,
      message: event.title.slice(0, 512),
      branch: event.headBranch,
      commitSha: event.headSha,
      pullRequestNumber: event.number
    });
  }

  private async queueOnce(input: {
    projectId: string;
    kind: IacRunKind;
    trigger: IacRunTrigger;
    message: string;
    branch: string;
    commitSha: string;
    pullRequestNumber?: number;
  }): Promise<IacRun | null> {
    const duplicate = await this.runStore.findActiveForCommit(input);
    if (duplicate) return null;
    return this.runService.queueRun({ ...input, createdByUserId: null });
  }
}
