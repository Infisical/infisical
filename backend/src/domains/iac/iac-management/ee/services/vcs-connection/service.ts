import { createHmac, timingSafeEqual } from "node:crypto";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ProjectPermissionIacSettingsActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacRun, IacRunKind, IacRunTrigger } from "../../models/iac-run";
import { IacStack } from "../../models/iac-stack";
import { IacVcsConnection, TIacVcsEvent } from "../../models/iac-vcs-connection";
import {
  IAC_MAX_PROJECTS_PER_REPOSITORY,
  iacProjectLock,
  TIacStackStore,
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
  speculativePlansEnabled: boolean;
  postPlanComments: boolean;
};

// A pull request a stack would have planned had it changed a path the stack watches.
// It carries the connection the delivery was verified against: a replica may not hold it yet, or may still hold the
// repository the project tracked before, and nothing reports a skipped plan a second time.
export type TIacSkippedPlan = {
  connection: IacVcsConnection;
  stackId: string;
  commitSha: string;
  pullRequestNumber: number;
};

export type TIacWebhookRuns = { started: IacRun[]; superseded: IacRun[]; skipped: TIacSkippedPlan[] };

export type TIacVcsConnectionService = {
  findConnection(input: TProjectInput): Promise<IacVcsConnection | null>;
  // Saves the settings. The repository is never called from here: the caller checks it can be read first.
  saveConnection(input: TProjectInput & TVcsSettings): Promise<IacVcsConnection>;
  deleteConnection(input: TProjectInput): Promise<IacVcsConnection>;
  // Without a permission check, for the caller that fetches source and reports run outcomes.
  findConnectionForProject(projectId: string): Promise<IacVcsConnection | null>;
  // Checks the signature against the GitHub App's webhook secret, then starts the run the event calls for in every
  // stack that watches the change, in every project tracking the repository through the installation it came from. `superseded` holds the older
  // pull request runs those new runs canceled, whose outcome the repository has not been told yet. `skipped` holds
  // the stacks that plan the pull request's branch and watch none of its changes, which the repository is told too:
  // a status that branch protection requires would otherwise never arrive.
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
    // The files a pull request changes, asked of the provider. Null when there are too many to list.
    getPullRequestChangedPaths: (connection: IacVcsConnection, pullRequestNumber: number) => Promise<string[] | null>;
  }): Promise<TIacWebhookRuns>;
};

export class IacVcsConnectionService implements TIacVcsConnectionService {
  constructor(
    private readonly vcsConnectionStore: TIacVcsConnectionStore,
    private readonly stackStore: TIacStackStore,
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
    getPullRequestHead,
    getPullRequestChangedPaths
  }: Parameters<TIacVcsConnectionService["receiveWebhook"]>[0]): Promise<TIacWebhookRuns> {
    const refusal = new AuthenticationRefusedError({ message: "Invalid webhook signature" });
    if (!webhookSecret || !signature) throw refusal;
    const expected = Buffer.from(`sha256=${createHmac("sha256", webhookSecret).update(rawBody).digest("hex")}`);
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw refusal;

    const event = toEvent();
    if (!event) return { started: [], superseded: [], skipped: [] };
    // A delivery is never sent again, so a connection saved a moment ago must not be missed on a replica.
    const connections = await this.vcsConnectionStore.findByRepository(event.repository, {
      readFrom: ReadFrom.Primary
    });
    const started: IacRun[] = [];
    const superseded: IacRun[] = [];
    const skipped: TIacSkippedPlan[] = [];
    const failures: unknown[] = [];
    for (const connection of connections) {
      try {
        // eslint-disable-next-line no-await-in-loop -- each project asks the provider and each stack takes its own lock
        if (await usesInstallation(connection, event.installationId)) {
          // eslint-disable-next-line no-await-in-loop -- as above
          const stacks = await this.stackStore.listByProjectId(connection.projectId, { readFrom: ReadFrom.Primary });
          // Asked once per project, and only when a stack that would plan the pull request watches paths.
          let changedPaths: Promise<string[] | null> | undefined;
          const getChangedPaths = () => {
            changedPaths ??=
              event.kind === "push"
                ? Promise.resolve(event.changedPaths)
                : getPullRequestChangedPaths(connection, event.number);
            return changedPaths;
          };
          // Every stack of a project asks about the same branch or pull request, so the provider answers once.
          let branchHead: ReturnType<typeof getBranchHead> | undefined;
          let pullRequestHead: ReturnType<typeof getPullRequestHead> | undefined;
          const ask: Pick<
            Parameters<TIacVcsConnectionService["receiveWebhook"]>[0],
            "getBranchHead" | "getPullRequestHead"
          > = {
            getBranchHead: (...args) => {
              branchHead ??= getBranchHead(...args);
              return branchHead;
            },
            getPullRequestHead: (...args) => {
              pullRequestHead ??= getPullRequestHead(...args);
              return pullRequestHead;
            }
          };
          for (const stack of stacks) {
            try {
              // eslint-disable-next-line no-await-in-loop -- as above
              const queued = await this.startRunFor(connection, stack, event, {
                ...ask,
                getChangedPaths
              });
              if (queued?.run) started.push(queued.run);
              if (queued) superseded.push(...queued.superseded);
              if (queued?.skipped) skipped.push(queued.skipped);
            } catch (error) {
              // One stack's failure must not keep the event from the others that watch the change.
              failures.push(error);
            }
          }
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
    return { started, superseded, skipped };
  }

  private async startRunFor(
    connection: IacVcsConnection,
    stack: IacStack,
    event: TIacVcsEvent,
    {
      getBranchHead,
      getPullRequestHead,
      getChangedPaths
    }: Pick<Parameters<TIacVcsConnectionService["receiveWebhook"]>[0], "getBranchHead" | "getPullRequestHead"> & {
      getChangedPaths: () => Promise<string[] | null>;
    }
  ): Promise<{ run: IacRun | null; superseded: IacRun[]; skipped?: TIacSkippedPlan } | null> {
    const branch = stack.trackedBranch(connection.branch);
    const target = { projectId: stack.projectId, stackId: stack.id };
    if (event.kind === "push") {
      if (event.branch !== branch || !stack.watches(await getChangedPaths())) return null;
      // Deliveries can arrive out of order or be redelivered. Applying an older commit after a newer one would
      // roll the infrastructure back, so the run is for the branch's current head. That head contains the pushed
      // change, which a later push that touches no watched path would otherwise leave unplanned.
      const head = await getBranchHead(connection, event.branch);
      const message = head.commitSha === event.commitSha ? event.message : head.message;
      return this.queueOnce({
        ...target,
        kind: IacRunKind.PlanAndApply,
        trigger: IacRunTrigger.VcsPush,
        message: message.split("\n")[0].slice(0, 512),
        branch: event.branch,
        commitSha: head.commitSha
      });
    }
    if (!connection.plansPullRequest(event) || event.baseBranch !== branch) return null;
    // A stack that watches every path plans without the provider being asked what the pull request changes.
    const isWatched = stack.watchesEverything || stack.watches(await getChangedPaths());
    // A late or redelivered event for an older commit would cancel the plan of the head and plan a commit nobody can
    // merge any more. The event for the head plans it, so an older one is dropped.
    if ((await getPullRequestHead(connection, event.number)) !== event.headSha) return null;
    if (!isWatched)
      return {
        run: null,
        superseded: [],
        skipped: { connection, stackId: stack.id, commitSha: event.headSha, pullRequestNumber: event.number }
      };
    return this.queueOnce({
      ...target,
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
    stackId: string;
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
