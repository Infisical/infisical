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
const MAX_STACK_NAME_LENGTH = 64;
const MAX_STACK_DESCRIPTION_LENGTH = 512;
const MAX_BRANCH_LENGTH = 255;
const MAX_TRIGGER_PATHS = 50;
const MAX_TRIGGER_PATH_LENGTH = 512;
const STACK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// What the engine sends on its own LOCK call. Kept verbatim: it is returned to a second caller as the conflict body.
export type TIacEngineLock = {
  id: string;
  runId: string;
  info: Record<string, unknown>;
};

export type TIacStackLock =
  | { kind: "run"; lockId: string; runId: string; lockedAt: Date }
  | { kind: "user"; lockId: string; userId: string; reason: string; lockedAt: Date };

export type TIacStackRecord = {
  id: string;
  projectId: string;
  name: string;
  description: string;
  engine: IacEngine;
  engineVersion: string;
  customImage: string | null;
  customCommand: string | null;
  workingDirectory: string;
  autoApply: boolean;
  // Null tracks the branch of the project's repository connection.
  branch: string | null;
  triggerPaths: string[];
  currentStateVersionId: string | null;
  lockId: string | null;
  lockedByRunId: string | null;
  lockedByUserId: string | null;
  lockReason: string | null;
  lockedAt: Date | null;
  engineLock: TIacEngineLock | null;
  createdAt: Date;
};

export type TIacStackSource = { branch: string | null; triggerPaths: string[] };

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

const normalizeName = (value: string) => {
  const name = value.trim();
  if (!STACK_NAME_PATTERN.test(name)) {
    throw new RuleViolationError({
      message: `'${name.slice(0, MAX_STACK_NAME_LENGTH)}' is not a valid stack name. Use 1 to ${MAX_STACK_NAME_LENGTH} letters, digits, hyphens and underscores, starting with a letter or digit.`
    });
  }
  return name;
};

const normalizeDescription = (value: string) => {
  const description = value.trim();
  if (description.length > MAX_STACK_DESCRIPTION_LENGTH) {
    throw new RuleViolationError({
      message: `Stack description cannot be longer than ${MAX_STACK_DESCRIPTION_LENGTH} characters`
    });
  }
  return description;
};

const normalizeBranch = (value: string | null) => {
  const branch = value?.trim() ?? "";
  if (branch.length > MAX_BRANCH_LENGTH) {
    throw new RuleViolationError({ message: `A branch name cannot be longer than ${MAX_BRANCH_LENGTH} characters` });
  }
  return branch || null;
};

// Changed files are listed from the repository root, so `./envs/prod` is watched as `envs/prod`.
const watchedDirectory = (workingDirectory: string) =>
  workingDirectory
    .split("/")
    .filter((segment) => segment && segment !== ".")
    .join("/");

// A stack that watches paths always watches its own working directory: a change to its configuration that starts no
// run is the one mistake a watched path must not allow. A stack at the repository root has no directory to add.
const normalizeTriggerPaths = (paths: string[], workingDirectory: string) => {
  const given = paths
    .map((path) =>
      path
        .trim()
        .replace(/^\/+/, "")
        // `modules/**` is how other tools spell "everything under modules", so it is read as that prefix.
        .replace(/\/\*{1,2}$/, "")
        .replace(/\/+$/, "")
    )
    .filter(Boolean);
  const triggerPaths = [...new Set(given.length && workingDirectory ? [workingDirectory, ...given] : given)];
  const pattern = triggerPaths.find((path) => /[*?]/.test(path));
  if (pattern) {
    throw new RuleViolationError({
      message: `'${pattern}' is a pattern. A trigger path is a file or a directory, such as modules/network, and matches everything under it.`
    });
  }
  if (triggerPaths.length > MAX_TRIGGER_PATHS) {
    throw new RuleViolationError({ message: `At most ${MAX_TRIGGER_PATHS} trigger paths are allowed` });
  }
  if (triggerPaths.some((path) => path.length > MAX_TRIGGER_PATH_LENGTH)) {
    throw new RuleViolationError({
      message: `A trigger path cannot be longer than ${MAX_TRIGGER_PATH_LENGTH} characters`
    });
  }
  return triggerPaths;
};

// A trigger path is a directory prefix (`modules/network`) or a file. No globs: a prefix covers what teams ask for
// and cannot be written in a way that silently matches nothing.
const isUnder = (file: string, triggerPath: string) => {
  const prefix = triggerPath.replace(/\/+$/, "");
  return file === prefix || file.startsWith(`${prefix}/`);
};

// Starts with a letter or digit, so the executor can never read it as a container runtime option.
const IMAGE_REFERENCE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]*$/;

// A stack is one piece of infrastructure in a project: its own configuration directory and branch, its own state,
// runs and variables, and the lock that decides who may change that state. A project holds many.
//
// The lock has one holder at a time, a run or a user. A run takes it when its plan job is claimed and keeps it until
// the run ends, through the wait for confirmation, so the plan that gets applied is the plan that was reviewed.
// Every method here assumes the caller holds the stack's advisory lock (`iacStackLock`), which is what makes
// "check the holder, then write" atomic.
export class IacStack {
  private constructor(private record: TIacStackRecord) {}

  static create(input: {
    projectId: string;
    name: string;
    description?: string;
    settings?: Partial<TIacExecutionSettings>;
    source?: Partial<TIacStackSource>;
    now: Date;
  }): IacStack {
    const stack = new IacStack({
      id: randomUUID(),
      projectId: input.projectId,
      name: normalizeName(input.name),
      description: normalizeDescription(input.description ?? ""),
      engine: IacEngine.OpenTofu,
      engineVersion: DEFAULT_ENGINE_VERSION[IacEngine.OpenTofu],
      customImage: null,
      customCommand: null,
      workingDirectory: "",
      autoApply: false,
      branch: null,
      triggerPaths: [],
      currentStateVersionId: null,
      lockId: null,
      lockedByRunId: null,
      lockedByUserId: null,
      lockReason: null,
      lockedAt: null,
      engineLock: null,
      createdAt: input.now
    });
    if (input.settings) stack.configure(input.settings, input.source);
    else if (input.source) stack.setSource(input.source);
    return stack;
  }

  static restore(record: TIacStackRecord): IacStack {
    return new IacStack({ ...record });
  }

  get id() {
    return this.record.id;
  }

  get projectId() {
    return this.record.projectId;
  }

  get name() {
    return this.record.name;
  }

  get currentStateVersionId() {
    return this.record.currentStateVersionId;
  }

  get executionSettings(): TIacExecutionSettings {
    const { engine, engineVersion, customImage, customCommand, workingDirectory, autoApply } = this.record;
    return { engine, engineVersion, customImage, customCommand, workingDirectory, autoApply };
  }

  get lock(): TIacStackLock | null {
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

  // Watched paths saved with the settings are read against the new working directory, not the one being replaced.
  configure(input: Partial<TIacExecutionSettings>, source: Partial<TIacStackSource> = {}): void {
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
    const directory = watchedDirectory(next.workingDirectory);
    const triggerPaths =
      source.triggerPaths === undefined
        ? this.triggerPathsFollowing(directory)
        : normalizeTriggerPaths(source.triggerPaths, directory);
    const branch = source.branch === undefined ? this.record.branch : normalizeBranch(source.branch);
    this.record = { ...this.record, ...next, branch, triggerPaths };
  }

  // The watched paths follow the working directory. A stack given its first one starts watching it instead of every
  // change: in a repository that holds many stacks, a run for each of them on every push is never what was meant.
  // A stack that already had a directory and runs on any change was left that way on purpose, so it stays.
  private triggerPathsFollowing(workingDirectory: string): string[] {
    const { triggerPaths } = this.record;
    const previous = watchedDirectory(this.record.workingDirectory);
    if (workingDirectory === previous) return triggerPaths;
    if (triggerPaths.length === 0) return previous ? [] : [workingDirectory];
    // Paths saved before trailing slashes were dropped can still carry one.
    const others = triggerPaths.filter((path) => path.replace(/\/+$/, "") !== previous);
    // With nothing else watched, an empty list would mean "any change", so the new directory is the list.
    return normalizeTriggerPaths(others.length ? others : [workingDirectory], workingDirectory);
  }

  describe(input: { name?: string; description?: string }): void {
    if (input.name !== undefined) this.record.name = normalizeName(input.name);
    if (input.description !== undefined) this.record.description = normalizeDescription(input.description);
  }

  setSource(input: Partial<TIacStackSource>): void {
    if (input.branch !== undefined) this.record.branch = normalizeBranch(input.branch);
    if (input.triggerPaths !== undefined) {
      this.record.triggerPaths = normalizeTriggerPaths(
        input.triggerPaths,
        watchedDirectory(this.record.workingDirectory)
      );
    }
  }

  // The branch whose pushes apply to this stack and whose pull requests it plans.
  trackedBranch(projectBranch: string): string {
    return this.record.branch ?? projectBranch;
  }

  get watchesEverything() {
    return this.record.triggerPaths.length === 0;
  }

  // `changedPaths` is null when the provider could not list them (a push with too many commits), which runs.
  watches(changedPaths: string[] | null): boolean {
    if (this.record.triggerPaths.length === 0 || changedPaths === null) return true;
    return changedPaths.some((file) => this.record.triggerPaths.some((path) => isUnder(file, path)));
  }

  // Deleting a stack deletes its state, so it is refused while anything could still be writing it.
  assertDeletable(): void {
    const { lock } = this;
    if (!lock) return;
    throw new StateConflictError({
      message:
        lock.kind === "run"
          ? "A run is in progress in this stack. Wait for it to finish, or cancel or discard it, before deleting the stack."
          : "The stack is locked. Unlock it before deleting it."
    });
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
    if (!lock) throw new StateConflictError({ message: "The stack is not locked" });
    if (lock.kind === "run") {
      throw new StateConflictError({
        message: "The stack is locked by a run. Cancel or discard that run, or force-unlock the stack."
      });
    }
    if (lock.userId !== userId) {
      throw new StateConflictError({
        message: "The stack was locked by someone else. Ask them to unlock it, or have an admin force-unlock it."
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
    if (!lock) throw new StateConflictError({ message: "The stack is not locked" });
    this.clearLock();
    return { runId: lock.kind === "run" ? lock.runId : null };
  }

  assertHeldByRun(runId: string): void {
    if (!this.isHeldByRun(runId)) {
      throw new StateConflictError({
        message: "This run no longer holds the stack's lock, so it cannot change the stack's state"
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

  // The only way the state pointer moves outside a run. Whoever locked the stack by hand may still import, which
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
        message: "The stack was locked by someone else. Ask them to unlock it before importing state."
      });
    }
    this.record.currentStateVersionId = input.stateVersionId;
  }

  // What a reader who may not read the settings sees: a custom image and command can name private registries and
  // carry arguments that only the settings were meant to show.
  withoutCustomEngine(): IacStack {
    return IacStack.restore({ ...this.toJSON(), customImage: null, customCommand: null });
  }

  toJSON(): TIacStackRecord {
    return { ...this.record };
  }

  private assertUnlocked(): void {
    const { lock } = this;
    if (!lock) return;
    throw new StateConflictError({
      message:
        lock.kind === "run"
          ? "The stack is locked by a run that has not finished"
          : "The stack is locked by a user. Unlock it before starting a run."
    });
  }

  private setLock(holder: Pick<TIacStackRecord, "lockedByRunId" | "lockedByUserId" | "lockReason">, now: Date): void {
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
