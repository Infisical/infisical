import { randomUUID } from "node:crypto";

import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

export enum IacEngine {
  OpenTofu = "opentofu",
  Terraform = "terraform",
  Custom = "custom"
}

const DEFAULT_ENGINE_VERSION: Record<IacEngine, string> = {
  [IacEngine.OpenTofu]: "1.10.6",
  [IacEngine.Terraform]: "1.5.7",
  [IacEngine.Custom]: ""
};

const ENGINE_VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;
const MAX_WORKING_DIRECTORY_LENGTH = 512;
const MAX_LOCK_REASON_LENGTH = 512;

// What the engine sends on its own LOCK call. Kept verbatim: it is returned to a second caller as the conflict body.
export type TIacEngineLock = {
  id: string;
  runId: string;
  info: Record<string, unknown>;
};

export type TIacProjectSettingsLock =
  | { kind: "run"; lockId: string; runId: string; lockedAt: Date }
  | { kind: "user"; lockId: string; userId: string; reason: string; lockedAt: Date };

export type TIacProjectSettingsRecord = {
  id: string;
  projectId: string;
  orgId: string;
  engine: IacEngine;
  engineVersion: string;
  customImage: string | null;
  customCommand: string | null;
  workingDirectory: string;
  autoApply: boolean;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  currentStateVersionId: string | null;
  lockId: string | null;
  lockedByRunId: string | null;
  lockedByUserId: string | null;
  lockReason: string | null;
  lockedAt: Date | null;
  engineLock: TIacEngineLock | null;
};

export type TIacExecutionSettings = {
  engine: IacEngine;
  engineVersion: string;
  customImage: string | null;
  customCommand: string | null;
  workingDirectory: string;
  autoApply: boolean;
};

const normalizeWorkingDirectory = (value: string) => {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed.length > MAX_WORKING_DIRECTORY_LENGTH) {
    throw new RuleViolationError({
      message: `Working directory cannot be longer than ${MAX_WORKING_DIRECTORY_LENGTH} characters`
    });
  }
  if (trimmed.split("/").some((segment) => segment === "..")) {
    throw new RuleViolationError({ message: "Working directory cannot contain '..'" });
  }
  return trimmed;
};

// Starts with a letter or digit, so the executor can never read it as a container runtime option.
const IMAGE_REFERENCE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]*$/;

// One per project: how runs execute, and the lock that decides who may change the project's state.
//
// The lock has one holder at a time, a run or a user. A run takes it when its plan job is claimed and keeps it until
// the run ends, through the wait for confirmation, so the plan that gets applied is the plan that was reviewed.
// Every method here assumes the caller holds the project's advisory lock (`iacProjectLock`), which is what makes
// "check the holder, then write" atomic.
export class IacProjectSettings {
  private constructor(private record: TIacProjectSettingsRecord) {}

  static create(input: { projectId: string; orgId: string }): IacProjectSettings {
    return new IacProjectSettings({
      id: randomUUID(),
      projectId: input.projectId,
      orgId: input.orgId,
      engine: IacEngine.OpenTofu,
      engineVersion: DEFAULT_ENGINE_VERSION[IacEngine.OpenTofu],
      customImage: null,
      customCommand: null,
      workingDirectory: "",
      autoApply: false,
      gatewayId: null,
      gatewayPoolId: null,
      currentStateVersionId: null,
      lockId: null,
      lockedByRunId: null,
      lockedByUserId: null,
      lockReason: null,
      lockedAt: null,
      engineLock: null
    });
  }

  static restore(record: TIacProjectSettingsRecord): IacProjectSettings {
    return new IacProjectSettings({ ...record });
  }

  get id() {
    return this.record.id;
  }

  get projectId() {
    return this.record.projectId;
  }

  get orgId() {
    return this.record.orgId;
  }

  get currentStateVersionId() {
    return this.record.currentStateVersionId;
  }

  get executor(): { gatewayId: string | null; gatewayPoolId: string | null } {
    return { gatewayId: this.record.gatewayId, gatewayPoolId: this.record.gatewayPoolId };
  }

  get hasExecutor() {
    return Boolean(this.record.gatewayId || this.record.gatewayPoolId);
  }

  get executionSettings(): TIacExecutionSettings {
    const { engine, engineVersion, customImage, customCommand, workingDirectory, autoApply } = this.record;
    return { engine, engineVersion, customImage, customCommand, workingDirectory, autoApply };
  }

  get lock(): TIacProjectSettingsLock | null {
    const { lockId, lockedByRunId, lockedByUserId, lockedAt, lockReason } = this.record;
    if (!lockId || !lockedAt) return null;
    if (lockedByRunId) return { kind: "run", lockId, runId: lockedByRunId, lockedAt };
    if (lockedByUserId) {
      return { kind: "user", lockId, userId: lockedByUserId, reason: lockReason ?? "", lockedAt };
    }
    return null;
  }

  get engineLock() {
    return this.record.engineLock;
  }

  configure(input: Partial<TIacExecutionSettings>): void {
    const next = { ...this.executionSettings, ...input };
    if (!Object.values(IacEngine).includes(next.engine)) {
      throw new RuleViolationError({ message: `Unknown engine '${String(next.engine)}'` });
    }

    if (next.engine === IacEngine.Custom) {
      if (!next.customImage?.trim()) {
        throw new RuleViolationError({ message: "A custom engine needs a container image" });
      }
      if (!next.customCommand?.trim()) {
        throw new RuleViolationError({ message: "A custom engine needs a command to run" });
      }
      next.customImage = next.customImage.trim();
      if (!IMAGE_REFERENCE_PATTERN.test(next.customImage)) {
        throw new RuleViolationError({
          message: `'${next.customImage}' is not a container image reference like registry.example.com/team/image:tag`
        });
      }
      next.customCommand = next.customCommand.trim();
      next.engineVersion = "";
    } else {
      // Switching engine without naming a version takes that engine's default, never the other engine's version.
      if (input.engine && input.engine !== this.record.engine && input.engineVersion === undefined) {
        next.engineVersion = DEFAULT_ENGINE_VERSION[next.engine];
      }
      if (!ENGINE_VERSION_PATTERN.test(next.engineVersion)) {
        throw new RuleViolationError({
          message: `Engine version '${next.engineVersion}' is not a version number like 1.10.6`
        });
      }
      next.customImage = null;
      next.customCommand = null;
    }

    next.workingDirectory = normalizeWorkingDirectory(next.workingDirectory);
    this.record = { ...this.record, ...next };
  }

  setExecutor(executor: { gatewayId: string | null; gatewayPoolId: string | null }): void {
    if (executor.gatewayId && executor.gatewayPoolId) {
      throw new RuleViolationError({ message: "Choose a gateway or a gateway pool as the executor, not both" });
    }
    this.record.gatewayId = executor.gatewayId;
    this.record.gatewayPoolId = executor.gatewayPoolId;
  }

  isHeldByRun(runId: string): boolean {
    return this.record.lockedByRunId === runId;
  }

  // A run may start when nobody holds the lock, or when it already does (its apply after its own plan).
  canBeLockedByRun(runId: string): boolean {
    return this.lock === null || this.isHeldByRun(runId);
  }

  lockForRun(runId: string, now: Date): void {
    if (this.isHeldByRun(runId)) return;
    this.assertUnlocked();
    this.setLock({ lockedByRunId: runId, lockedByUserId: null, lockReason: null }, now);
  }

  lockByUser(userId: string, reason: string, now: Date): void {
    this.assertUnlocked();
    const trimmed = reason.trim();
    if (trimmed.length > MAX_LOCK_REASON_LENGTH) {
      throw new RuleViolationError({
        message: `Lock reason cannot be longer than ${MAX_LOCK_REASON_LENGTH} characters`
      });
    }
    this.setLock({ lockedByRunId: null, lockedByUserId: userId, lockReason: trimmed }, now);
  }

  // Releases a lock the same user took. A run's lock is never released this way: it ends with the run, or by
  // forceUnlock, which is also how someone else's lock is removed.
  unlockByUser(userId: string): void {
    const { lock } = this;
    if (!lock) throw new StateConflictError({ message: "The project is not locked" });
    if (lock.kind === "run") {
      throw new StateConflictError({
        message: "The project is locked by a run. Cancel or discard that run, or force-unlock the project."
      });
    }
    if (lock.userId !== userId) {
      throw new StateConflictError({
        message: "The project was locked by someone else. Ask them to unlock it, or have an admin force-unlock it."
      });
    }
    this.clearLock();
  }

  // Returns false when the run does not hold the lock, so a run that was force-unlocked cannot release its successor's.
  releaseRun(runId: string): boolean {
    if (!this.isHeldByRun(runId)) return false;
    this.clearLock();
    return true;
  }

  // Returns the run that lost the lock, which the caller must end: a run without the lock may not write state.
  forceUnlock(): { runId: string | null } {
    const { lock } = this;
    if (!lock) throw new StateConflictError({ message: "The project is not locked" });
    this.clearLock();
    return { runId: lock.kind === "run" ? lock.runId : null };
  }

  assertHeldByRun(runId: string): void {
    if (!this.isHeldByRun(runId)) {
      throw new StateConflictError({
        message: "This run no longer holds the project lock, so it cannot change the project's state"
      });
    }
  }

  // The engine's LOCK call. Returns the lock already in place when it belongs to someone else.
  acquireEngineLock(runId: string, id: string, info: Record<string, unknown>): TIacEngineLock | null {
    this.assertHeldByRun(runId);
    const current = this.record.engineLock;
    if (current && current.id !== id) return current;
    this.record.engineLock = { id, runId, info };
    return null;
  }

  releaseEngineLock(runId: string): void {
    if (this.record.engineLock?.runId === runId) this.record.engineLock = null;
  }

  // The only way the state pointer moves forward from a run. `engineLockId` is what the engine sent with the write.
  recordStateFromRun(input: { runId: string; stateVersionId: string; engineLockId: string | null }): void {
    this.assertHeldByRun(input.runId);
    const current = this.record.engineLock;
    if (current && input.engineLockId !== current.id) {
      throw new StateConflictError({ message: "The state write does not carry the current engine lock ID" });
    }
    this.record.currentStateVersionId = input.stateVersionId;
  }

  // The only way the state pointer moves outside a run. Whoever locked the project by hand may still import, which
  // is how a migration keeps runs out while the state is replaced.
  recordImportedState(input: { userId: string | null; stateVersionId: string }): void {
    const { lock } = this;
    if (lock?.kind === "run") {
      throw new StateConflictError({
        message: "A run is in progress. Wait for it to finish, or cancel or discard it, before importing state."
      });
    }
    if (lock && lock.userId !== input.userId) {
      throw new StateConflictError({
        message: "The project was locked by someone else. Ask them to unlock it before importing state."
      });
    }
    this.record.currentStateVersionId = input.stateVersionId;
  }

  toJSON(): TIacProjectSettingsRecord {
    return { ...this.record };
  }

  private assertUnlocked(): void {
    const { lock } = this;
    if (!lock) return;
    throw new StateConflictError({
      message:
        lock.kind === "run"
          ? "The project is locked by a run that has not finished"
          : "The project is locked by a user. Unlock it before starting a run."
    });
  }

  private setLock(
    holder: Pick<TIacProjectSettingsRecord, "lockedByRunId" | "lockedByUserId" | "lockReason">,
    now: Date
  ): void {
    this.record = { ...this.record, ...holder, lockId: randomUUID(), lockedAt: now, engineLock: null };
  }

  private clearLock(): void {
    this.record = {
      ...this.record,
      lockId: null,
      lockedByRunId: null,
      lockedByUserId: null,
      lockReason: null,
      lockedAt: null,
      engineLock: null
    };
  }
}
