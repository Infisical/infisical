import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  QuotaExceededError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionIacRunActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacPlanReview, TIacReviewableOutputChange, TIacReviewableResourceChange } from "../../models/iac-plan-review";
import { IacProjectSettings } from "../../models/iac-project-settings";
import { IacRun, IacRunKind, IacRunStatus, IacRunTrigger } from "../../models/iac-run";
import { IacRunJob, IacRunJobType } from "../../models/iac-run-job";
import { IacVcsProvider } from "../../models/iac-vcs-connection";
import { iacProjectLock, TIacClock, TIacRunJobStore, TIacRunLogStore, TIacRunStore, TIacStores } from "../dependencies";
import { decryptManyWithProjectKey, decryptWithProjectKey } from "../helpers/project-cipher";
import { endRun, findRunOrThrow, lockProjectSettings } from "../helpers/run-lifecycle";
import { TIacPermissionService, userIdOf } from "../permission/service";

// Runs that have not ended. Bounds the queue a misfiring webhook or script can build up behind the project lock.
const MAX_ACTIVE_RUNS_PER_PROJECT = 50;
// Counted apart, so open pull requests can never fill the queue pushes and manual runs need. A new commit replaces
// its pull request's older plans, so this is roughly the number of pull requests being planned at once.
const MAX_ACTIVE_PULL_REQUEST_RUNS_PER_PROJECT = 25;
const MAX_LOG_CHUNKS_PER_READ = 200;

// Plans of a pull request's older commits only hold up the gateway: nobody can act on them once a newer commit is
// pushed. A speculative plan holds no lock and writes no state, so stopping one mid-run is safe.
const supersedePullRequestRuns = async (
  stores: TIacStores,
  projectSettings: IacProjectSettings,
  pullRequestNumber: number,
  now: Date
): Promise<IacRun[]> => {
  const older = await stores.runStore.listActiveForPullRequest({
    projectId: projectSettings.projectId,
    pullRequestNumber
  });
  const canceled: IacRun[] = [];
  for (const run of older) {
    // eslint-disable-next-line no-await-in-loop -- one pull request has few unfinished runs
    const running = (await stores.runJobStore.listByRunId(run.id)).find((job) => job.isRunning);
    if (running) {
      running.requestCancel(now);
      // eslint-disable-next-line no-await-in-loop -- as above
      await stores.runJobStore.save(running);
    } else {
      run.cancel(now, "Replaced by a plan of a newer commit to the pull request.");
      // eslint-disable-next-line no-await-in-loop -- as above
      await endRun(stores, { projectSettings, run, now, jobOutcome: "cancel" });
      canceled.push(run);
    }
  }
  return canceled;
};

type TProjectInput = { actor: TActorContext; projectId: string };
type TRunInput = TProjectInput & { runId: string };

export type TQueueRunInput = {
  projectId: string;
  kind: IacRunKind;
  trigger: IacRunTrigger;
  message: string;
  branch: string;
  commitSha: string;
  pullRequestNumber?: number | null;
  createdByUserId: string | null;
};

export type TIacRunLogs = { text: string; nextCursor: string | null; isComplete: boolean };

export type TIacRunService = {
  // The caller resolves the commit: the domain never talks to the repository.
  startRun(
    input: TProjectInput & { kind: IacRunKind; message: string; branch: string; commitSha: string }
  ): Promise<IacRun>;
  // For runs a webhook starts, which no actor authorized. The caller has verified the webhook. `run` is null when
  // the project already has an unfinished run for that trigger and commit. A pull request's new run replaces its
  // older ones: those not started yet are canceled and returned in `superseded`, and a running one is asked to stop.
  queueRun(input: TQueueRunInput): Promise<{ run: IacRun | null; superseded: IacRun[] }>;
  listRuns(
    input: TProjectInput & { statuses?: IacRunStatus[]; limit: number; offset: number }
  ): Promise<{ runs: IacRun[]; totalCount: number }>;
  getRun(input: TRunInput): Promise<{ run: IacRun; jobs: IacRunJob[] }>;
  findLastApplied(input: TProjectInput): Promise<IacRun | null>;
  confirmRun(input: TRunInput): Promise<IacRun>;
  discardRun(input: TRunInput): Promise<IacRun>;
  cancelRun(input: TRunInput): Promise<IacRun>;
  retryRun(input: TRunInput): Promise<IacRun>;
  getLogs(input: TRunInput & { cursor: string | null }): Promise<TIacRunLogs>;
  getPlanChanges(input: TRunInput): Promise<{
    resourceChanges: TIacReviewableResourceChange[];
    resourceChangesOmitted: number;
    outputChanges: TIacReviewableOutputChange[];
  } | null>;
  // Without a permission check, for the caller that reports a run's outcome to the repository.
  findRunForReport(input: { projectId: string; runId: string }): Promise<IacRun | null>;
};

export class IacRunService implements TIacRunService {
  constructor(
    private readonly runStore: TIacRunStore,
    private readonly runJobStore: TIacRunJobStore,
    private readonly runLogStore: TIacRunLogStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly clock: TIacClock
  ) {}

  async startRun({
    actor,
    projectId,
    kind,
    message,
    branch,
    commitSha
  }: TProjectInput & { kind: IacRunKind; message: string; branch: string; commitSha: string }): Promise<IacRun> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacRunActions.Plan, subject: ProjectPermissionSub.IacRuns });
    return this.createRunOrFail(
      {
        projectId,
        kind,
        trigger: IacRunTrigger.Manual,
        message,
        branch,
        commitSha,
        createdByUserId: userIdOf(actor)
      },
      // A run that applies by itself is refused for someone who could never confirm it; otherwise a Planner may
      // queue it and an Operator confirms. Checked on the settings the run is created with, not an earlier read.
      (settings) => {
        if (settings.autoApply && kind === IacRunKind.PlanAndApply) {
          permission.assert({ action: ProjectPermissionIacRunActions.Apply, subject: ProjectPermissionSub.IacRuns });
        }
      }
    );
  }

  async queueRun(input: TQueueRunInput): Promise<{ run: IacRun | null; superseded: IacRun[] }> {
    return this.createRun(input, undefined, undefined, true);
  }

  async retryRun({ actor, projectId, runId }: TRunInput): Promise<IacRun> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacRunActions.Plan, subject: ProjectPermissionSub.IacRuns });
    const original = await this.runStore.findById(projectId, runId);
    if (!original) throw new EntityNotFoundError({ message: `Run '${runId}' not found` });
    if (!original.isTerminal) {
      throw new StateConflictError({ message: "The run has not ended yet. Cancel it before retrying." });
    }
    if (!original.isRetryable) {
      throw new StateConflictError({
        message: "The run finished successfully, so there is nothing to retry. Start a new run instead."
      });
    }
    const { kind, trigger, message, branch, commitSha, repository, vcsProvider, pullRequestNumber } = original.toJSON();
    return this.createRunOrFail(
      { projectId, kind, trigger, message, branch, commitSha, pullRequestNumber, createdByUserId: userIdOf(actor) },
      (settings) => {
        if (settings.autoApply && kind === IacRunKind.PlanAndApply) {
          permission.assert({ action: ProjectPermissionIacRunActions.Apply, subject: ProjectPermissionSub.IacRuns });
        }
      },
      { repository, vcsProvider }
    );
  }

  private async createRunOrFail(
    input: TQueueRunInput,
    assertAllowed?: (settings: { autoApply: boolean }) => void,
    requiredSource?: { repository: string | null; vcsProvider: IacVcsProvider | null }
  ): Promise<IacRun> {
    const { run } = await this.createRun(input, assertAllowed, requiredSource);
    if (!run) throw new StateConflictError({ message: "The project already has an unfinished run for this commit" });
    return run;
  }

  private async createRun(
    input: TQueueRunInput,
    assertAllowed?: (settings: { autoApply: boolean }) => void,
    // A retried commit exists only in the repository its run was queued from.
    requiredSource?: { repository: string | null; vcsProvider: IacVcsProvider | null },
    // Set for webhook runs. Two deliveries of one event must not both queue a run, so the check runs under the lock
    // the insert holds. A retry is never one of these: it would cancel the plan of a newer commit.
    fromWebhook = false
  ): Promise<{ run: IacRun | null; superseded: IacRun[] }> {
    return this.transactionRunner.run(async ({ stores }) => {
      // The lock makes the count and the insert one step, and reads the settings the run is created with.
      await stores.locks.acquire(iacProjectLock(input.projectId));
      const projectSettings = await stores.projectSettingsStore.findByProjectId(input.projectId);
      if (fromWebhook && (await stores.runStore.findActiveForCommit(input))) return { run: null, superseded: [] };
      // A project that never saved settings has no executor, so it gets the same answer.
      if (!projectSettings?.hasExecutor) {
        throw new RuleViolationError({
          message: "Choose a gateway or gateway pool in the project's execution settings before starting a run"
        });
      }
      assertAllowed?.(projectSettings.executionSettings);
      const now = this.clock.now();
      const isPullRequest = input.trigger === IacRunTrigger.PullRequest;
      const superseded =
        fromWebhook && isPullRequest && input.pullRequestNumber
          ? await supersedePullRequestRuns(stores, projectSettings, input.pullRequestNumber, now)
          : [];
      const activeCount = await stores.runStore.countActive({ projectId: input.projectId, isPullRequest });
      const limit = isPullRequest ? MAX_ACTIVE_PULL_REQUEST_RUNS_PER_PROJECT : MAX_ACTIVE_RUNS_PER_PROJECT;
      if (activeCount >= limit) {
        throw new QuotaExceededError({
          message: isPullRequest
            ? `The project already has ${limit} unfinished pull request plans. Cancel some or wait for them to finish.`
            : `The project already has ${limit} unfinished runs. Cancel or finish some before starting another.`
        });
      }
      const connection = await stores.vcsConnectionStore.findByProjectId(input.projectId);
      if (
        requiredSource &&
        (!requiredSource.repository ||
          !connection?.tracks(requiredSource.repository) ||
          connection.provider !== requiredSource.vcsProvider)
      ) {
        throw new RuleViolationError({
          message: "The project's repository changed after this run was queued. Start a new run instead."
        });
      }
      const run = IacRun.create({
        ...input,
        repository: connection?.repository ?? null,
        vcsProvider: connection?.provider ?? null,
        settings: projectSettings.executionSettings,
        now
      });
      await stores.runStore.insert(run);
      await stores.runJobStore.insert(
        IacRunJob.create({
          runId: run.id,
          projectId: run.projectId,
          type: IacRunJobType.Plan,
          isSpeculative: run.isSpeculative,
          now
        })
      );
      return { run, superseded };
    });
  }

  async listRuns({ actor, projectId, ...query }: Parameters<TIacRunService["listRuns"]>[0]) {
    await this.assertCanRead(actor, projectId);
    return this.runStore.list({ projectId, ...query });
  }

  async getRun({ actor, projectId, runId }: TRunInput) {
    await this.assertCanRead(actor, projectId);
    const run = await this.runStore.findById(projectId, runId);
    if (!run) throw new EntityNotFoundError({ message: `Run '${runId}' not found` });
    return { run, jobs: await this.runJobStore.listByRunId(run.id) };
  }

  async findLastApplied({ actor, projectId }: TProjectInput) {
    await this.assertCanRead(actor, projectId);
    return this.runStore.findLastApplied(projectId);
  }

  async confirmRun({ actor, projectId, runId }: TRunInput): Promise<IacRun> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacRunActions.Apply, subject: ProjectPermissionSub.IacRuns });
    const userId = userIdOf(actor);
    if (!userId) throw new RuleViolationError({ message: "Only a user can confirm a run" });

    return this.transactionRunner.run(async ({ stores }) => {
      const projectSettings = await lockProjectSettings(stores, projectId);
      const run = await findRunOrThrow(stores, projectId, runId);
      const now = this.clock.now();
      run.confirm(userId);
      projectSettings.assertHeldByRun(run.id);
      // The run has held the lock since its plan, so this can only differ after a force-unlock. Checked
      // anyway: applying a plan over state it never saw is the failure the whole lock exists to prevent.
      if (run.isStale(projectSettings.currentStateVersionId)) {
        throw new StateConflictError({
          message: "The project's state changed after this plan was made. Discard the run and start a new one."
        });
      }
      await stores.runStore.save(run);
      await stores.runJobStore.insert(
        IacRunJob.create({ runId: run.id, projectId, type: IacRunJobType.Apply, isSpeculative: false, now })
      );
      return run;
    });
  }

  async discardRun({ actor, projectId, runId }: TRunInput): Promise<IacRun> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacRunActions.Apply, subject: ProjectPermissionSub.IacRuns });

    return this.transactionRunner.run(async ({ stores }) => {
      const projectSettings = await lockProjectSettings(stores, projectId);
      const run = await findRunOrThrow(stores, projectId, runId);
      const now = this.clock.now();
      run.discard(now);
      await endRun(stores, { projectSettings, run, now, jobOutcome: "cancel" });
      return run;
    });
  }

  async cancelRun({ actor, projectId, runId }: TRunInput): Promise<IacRun> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacRunActions.Cancel, subject: ProjectPermissionSub.IacRuns });

    return this.transactionRunner.run(async ({ stores }) => {
      const projectSettings = await lockProjectSettings(stores, projectId);
      const run = await findRunOrThrow(stores, projectId, runId);
      if (run.isTerminal) throw new StateConflictError({ message: `The run has already ended (${run.status})` });
      const now = this.clock.now();

      // A job an executor is running is asked to stop and keeps the lock until the executor answers (or its lease
      // runs out): the engine may be in the middle of writing state, and only it can stop cleanly.
      const jobs = await stores.runJobStore.listByRunId(run.id);
      const running = jobs.find((job) => job.isRunning);
      if (running) {
        running.requestCancel(now);
        await stores.runJobStore.save(running);
        return run;
      }
      run.cancel(now);
      await endRun(stores, { projectSettings, run, now, jobOutcome: "cancel" });
      return run;
    });
  }

  async getLogs({ actor, projectId, runId, cursor }: TRunInput & { cursor: string | null }): Promise<TIacRunLogs> {
    const { run } = await this.getRun({ actor, projectId, runId });
    const chunks = await this.runLogStore.listByRunId({ runId, afterId: cursor, limit: MAX_LOG_CHUNKS_PER_READ });
    const parts = await decryptManyWithProjectKey(
      this.kmsDataKeyService,
      projectId,
      chunks.map((chunk) => chunk.encryptedChunk)
    );
    const isLastPage = chunks.length < MAX_LOG_CHUNKS_PER_READ;
    return {
      text: Buffer.concat(parts).toString("utf8"),
      nextCursor: chunks.at(-1)?.id ?? cursor,
      isComplete: isLastPage && run.isTerminal
    };
  }

  async getPlanChanges({ actor, projectId, runId }: TRunInput) {
    await this.getRun({ actor, projectId, runId });
    const encryptedReview = await this.runStore.findPlanReview(runId);
    if (!encryptedReview) return null;
    const review = IacPlanReview.parse(await decryptWithProjectKey(this.kmsDataKeyService, projectId, encryptedReview));
    return {
      resourceChanges: review.resourceChanges,
      resourceChangesOmitted: review.resourceChangesOmitted,
      outputChanges: review.outputChanges
    };
  }

  findRunForReport({ projectId, runId }: { projectId: string; runId: string }): Promise<IacRun | null> {
    return this.runStore.findById(projectId, runId, { readFrom: ReadFrom.Primary });
  }

  private async assertCanRead(actor: TActorContext, projectId: string): Promise<void> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacRunActions.Read, subject: ProjectPermissionSub.IacRuns });
  }
}
