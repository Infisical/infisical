import { createHmac, timingSafeEqual } from "node:crypto";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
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

export type TIacWebhookRuns = { started: IacRun[]; superseded: IacRun[] };

export type TIacVcsConnectionService = {
  findConnection(input: TProjectInput): Promise<IacVcsConnection | null>;
  // Saves the settings. The repository is never called from here: the caller checks it can be read first.
  saveConnection(input: TProjectInput & TVcsSettings): Promise<IacVcsConnection>;
  deleteConnection(input: TProjectInput): Promise<IacVcsConnection>;
  // Without a permission check, for the caller that fetches source and reports run outcomes.
  findConnectionForProject(projectId: string): Promise<IacVcsConnection | null>;
  // Checks the signature against the GitHub App's webhook secret, then starts the run the event calls for in every
  // project that tracks the repository through the installation the event came from. `superseded` holds the older
  // pull request runs those new runs canceled, whose outcome the repository has not been told yet.
  receiveWebhook(input: {
    webhookSecret: string;
    signature: string | undefined;
    rawBody: Buffer;
    // Built from the body only after the signature is checked.
    toEvent: () => TIacVcsEvent | null;
    // Whether the connection's app connection stands for this installation now. An app that was reinstalled has a new
    // installation, so this is asked at delivery instead of remembered from when the repository was connected.
    usesInstallation: (connection: IacVcsConnection, installationId: string) => Promise<boolean>;
    // The current head of a branch, asked of the provider.
    getBranchHead: (connection: IacVcsConnection, branch: string) => Promise<{ commitSha: string; message: string }>;
    // The commit at a pull request's head now, asked of the provider.
    getPullRequestHead: (connection: IacVcsConnection, pullRequestNumber: number) => Promise<string>;
  }): Promise<TIacWebhookRuns>;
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
    getBranchHead,
    getPullRequestHead
  }: Parameters<TIacVcsConnectionService["receiveWebhook"]>[0]): Promise<TIacWebhookRuns> {
    const refusal = new AuthenticationRefusedError({ message: "Invalid webhook signature" });
    if (!webhookSecret || !signature) throw refusal;
    const expected = Buffer.from(`sha256=${createHmac("sha256", webhookSecret).update(rawBody).digest("hex")}`);
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw refusal;

    const event = toEvent();
    if (!event) return { started: [], superseded: [] };
    // A delivery is never sent again, so a connection saved a moment ago must not be missed on a replica.
    const connections = await this.vcsConnectionStore.findByRepository(event.repository, {
      readFrom: ReadFrom.Primary
    });
    const started: IacRun[] = [];
    const superseded: IacRun[] = [];
    const failures: unknown[] = [];
    for (const connection of connections) {
      try {
        // eslint-disable-next-line no-await-in-loop -- each project asks the provider and takes its own project lock
        const queued = (await usesInstallation(connection, event.installationId))
          ? // eslint-disable-next-line no-await-in-loop -- as above
            await this.startRunFor(connection, event, { getBranchHead, getPullRequestHead })
          : null;
        if (queued?.run) started.push(queued.run);
        if (queued) superseded.push(...queued.superseded);
      } catch (error) {
        // One project's failure must not keep the event from the others that track the repository.
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
    return { started, superseded };
  }

  private async startRunFor(
    connection: IacVcsConnection,
    event: TIacVcsEvent,
    {
      getBranchHead,
      getPullRequestHead
    }: Pick<Parameters<TIacVcsConnectionService["receiveWebhook"]>[0], "getBranchHead" | "getPullRequestHead">
  ): Promise<{ run: IacRun | null; superseded: IacRun[] } | null> {
    if (event.kind === "push") {
      if (!connection.matchesPush(event)) return null;
      // Deliveries can arrive out of order or be redelivered. Applying an older commit after a newer one would
      // roll the infrastructure back, so the run is for the branch's current head. That head contains the pushed
      // change, which a later push that touches no watched path would otherwise leave unplanned.
      const head = await getBranchHead(connection, event.branch);
      const message = head.commitSha === event.commitSha ? event.message : head.message;
      return this.queueOnce({
        projectId: connection.projectId,
        kind: IacRunKind.PlanAndApply,
        trigger: IacRunTrigger.VcsPush,
        message: message.split("\n")[0].slice(0, 512),
        branch: event.branch,
        commitSha: head.commitSha
      });
    }
    if (!connection.matchesPullRequest(event)) return null;
    // A late or redelivered event for an older commit would cancel the plan of the head and plan a commit nobody can
    // merge any more. The event for the head plans it, so an older one is dropped.
    if ((await getPullRequestHead(connection, event.number)) !== event.headSha) return null;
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
  }): Promise<{ run: IacRun | null; superseded: IacRun[] }> {
    return this.runService.queueRun({ ...input, createdByUserId: null });
  }
}
