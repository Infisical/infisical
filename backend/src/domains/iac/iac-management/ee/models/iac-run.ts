import { randomUUID } from "node:crypto";

import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

import { IacEngine, TIacExecutionSettings } from "./iac-stack";
import { IacVcsProvider } from "./iac-vcs-connection";

export enum IacRunStatus {
  Pending = "pending",
  Planning = "planning",
  NeedsConfirmation = "needs-confirmation",
  Applying = "applying",
  Applied = "applied",
  PlannedAndFinished = "planned-and-finished",
  Errored = "errored",
  Discarded = "discarded",
  Canceled = "canceled"
}

export enum IacRunKind {
  PlanAndApply = "plan-and-apply",
  Speculative = "speculative",
  Destroy = "destroy"
}

export enum IacRunTrigger {
  Manual = "manual",
  VcsPush = "vcs-push",
  PullRequest = "pull-request"
}

const TERMINAL_STATUSES = [
  IacRunStatus.Applied,
  IacRunStatus.PlannedAndFinished,
  IacRunStatus.Errored,
  IacRunStatus.Discarded,
  IacRunStatus.Canceled
];

const RETRYABLE_STATUSES = [IacRunStatus.Errored, IacRunStatus.Discarded, IacRunStatus.Canceled];

const MAX_MESSAGE_LENGTH = 512;

export type TIacPlanChanges = { add: number; change: number; destroy: number };

export type TIacRunRecord = {
  id: string;
  projectId: string;
  stackId: string;
  status: IacRunStatus;
  kind: IacRunKind;
  trigger: IacRunTrigger;
  message: string;
  branch: string;
  commitSha: string;
  // The repository connected when the run was queued, which is where its commit is.
  repository: string | null;
  vcsProvider: IacVcsProvider | null;
  pullRequestNumber: number | null;
  createdByUserId: string | null;
  confirmedByUserId: string | null;
  autoApply: boolean;
  engine: IacEngine;
  engineVersion: string;
  customImage: string | null;
  customCommand: string | null;
  workingDirectory: string;
  baseStateVersionId: string | null;
  resourcesToAdd: number | null;
  resourcesToChange: number | null;
  resourcesToDestroy: number | null;
  errorMessage: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
};

export enum IacPlanOutcome {
  // Nothing to apply, or the run may never apply. The run is over and gives the lock back.
  Finished = "finished",
  AwaitingConfirmation = "awaiting-confirmation",
  Apply = "apply"
}

export class IacRun {
  private constructor(
    private record: TIacRunRecord,
    private applyQueued = false
  ) {}

  static create(input: {
    projectId: string;
    stackId: string;
    kind: IacRunKind;
    trigger: IacRunTrigger;
    message: string;
    branch: string;
    commitSha: string;
    repository: string | null;
    vcsProvider: IacVcsProvider | null;
    pullRequestNumber?: number | null;
    createdByUserId: string | null;
    settings: TIacExecutionSettings;
    now: Date;
  }): IacRun {
    const message = input.message.trim();
    if (message.length > MAX_MESSAGE_LENGTH) {
      throw new RuleViolationError({ message: `Run message cannot be longer than ${MAX_MESSAGE_LENGTH} characters` });
    }
    if (input.kind === IacRunKind.Speculative && input.trigger === IacRunTrigger.VcsPush) {
      throw new RuleViolationError({ message: "A push to the tracked branch cannot start a speculative plan" });
    }
    if (input.trigger === IacRunTrigger.PullRequest && input.kind !== IacRunKind.Speculative) {
      throw new RuleViolationError({ message: "A pull request can only start a speculative plan" });
    }
    return new IacRun({
      id: randomUUID(),
      projectId: input.projectId,
      stackId: input.stackId,
      status: IacRunStatus.Pending,
      kind: input.kind,
      trigger: input.trigger,
      message,
      branch: input.branch,
      commitSha: input.commitSha,
      repository: input.repository,
      vcsProvider: input.vcsProvider,
      pullRequestNumber: input.pullRequestNumber ?? null,
      createdByUserId: input.createdByUserId,
      confirmedByUserId: null,
      // A destroy is always confirmed by a person, whatever the stack's auto-apply setting.
      autoApply: input.settings.autoApply && input.kind === IacRunKind.PlanAndApply,
      engine: input.settings.engine,
      engineVersion: input.settings.engineVersion,
      customImage: input.settings.customImage,
      customCommand: input.settings.customCommand,
      workingDirectory: input.settings.workingDirectory,
      baseStateVersionId: null,
      resourcesToAdd: null,
      resourcesToChange: null,
      resourcesToDestroy: null,
      errorMessage: null,
      startedAt: null,
      finishedAt: null,
      createdAt: input.now
    });
  }

  static restore(record: TIacRunRecord, { isApplyQueued }: { isApplyQueued: boolean }): IacRun {
    return new IacRun({ ...record }, isApplyQueued);
  }

  get id() {
    return this.record.id;
  }

  get projectId() {
    return this.record.projectId;
  }

  get stackId() {
    return this.record.stackId;
  }

  get status() {
    return this.record.status;
  }

  get kind() {
    return this.record.kind;
  }

  get createdAt() {
    return this.record.createdAt;
  }

  get baseStateVersionId() {
    return this.record.baseStateVersionId;
  }

  // A speculative plan only reads state, so it never takes the stack's lock and never applies.
  get isSpeculative() {
    return this.record.kind === IacRunKind.Speculative;
  }

  get isTerminal() {
    return TERMINAL_STATUSES.includes(this.record.status);
  }

  // True from the moment the apply is allowed until a gateway picks it up.
  get isWaitingToApply() {
    return this.record.status === IacRunStatus.Applying && this.applyQueued;
  }

  get isRetryable() {
    return RETRYABLE_STATUSES.includes(this.record.status);
  }

  startPlanning(now: Date): void {
    this.assertStatus([IacRunStatus.Pending], "start planning");
    this.record.status = IacRunStatus.Planning;
    this.record.startedAt = now;
  }

  finishPlan(input: {
    changes: TIacPlanChanges;
    needsApply: boolean;
    baseStateVersionId: string | null;
    now: Date;
  }): IacPlanOutcome {
    this.assertStatus([IacRunStatus.Planning], "finish its plan");
    this.record.resourcesToAdd = input.changes.add;
    this.record.resourcesToChange = input.changes.change;
    this.record.resourcesToDestroy = input.changes.destroy;
    this.record.baseStateVersionId = input.baseStateVersionId;

    if (this.isSpeculative || !input.needsApply) {
      this.record.status = IacRunStatus.PlannedAndFinished;
      this.record.finishedAt = input.now;
      return IacPlanOutcome.Finished;
    }
    if (this.record.autoApply) {
      this.record.status = IacRunStatus.Applying;
      this.applyQueued = true;
      return IacPlanOutcome.Apply;
    }
    this.record.status = IacRunStatus.NeedsConfirmation;
    return IacPlanOutcome.AwaitingConfirmation;
  }

  confirm(userId: string): void {
    this.assertStatus([IacRunStatus.NeedsConfirmation], "be confirmed");
    this.record.status = IacRunStatus.Applying;
    this.applyQueued = true;
    this.record.confirmedByUserId = userId;
  }

  // The plan was computed against `baseStateVersionId`. Applying it on top of anything else would overwrite changes
  // the plan never saw.
  isStale(currentStateVersionId: string | null): boolean {
    return this.record.baseStateVersionId !== currentStateVersionId;
  }

  finishApply(now: Date): void {
    this.assertStatus([IacRunStatus.Applying], "finish applying");
    this.record.status = IacRunStatus.Applied;
    this.record.finishedAt = now;
  }

  discard(now: Date): void {
    this.assertStatus([IacRunStatus.NeedsConfirmation], "be discarded");
    this.record.status = IacRunStatus.Discarded;
    this.record.finishedAt = now;
  }

  cancel(now: Date, reason?: string): void {
    if (this.isTerminal) {
      throw new StateConflictError({ message: `The run has already ended (${this.record.status})` });
    }
    this.record.status = IacRunStatus.Canceled;
    if (reason) this.record.errorMessage = reason;
    this.record.finishedAt = now;
  }

  // Idempotent: a run that already ended keeps its outcome.
  fail(message: string, now: Date): void {
    if (this.isTerminal) return;
    this.record.status = IacRunStatus.Errored;
    this.record.errorMessage = message;
    this.record.finishedAt = now;
  }

  toJSON(): TIacRunRecord {
    return { ...this.record };
  }

  private assertStatus(allowed: IacRunStatus[], action: string): void {
    if (!allowed.includes(this.record.status)) {
      throw new StateConflictError({ message: `The run cannot ${action} while it is ${this.record.status}` });
    }
  }
}
