import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { IacCloudCredential } from "../models/iac-cloud-credential";
import { IacProjectSettings } from "../models/iac-project-settings";
import { IacRun, IacRunStatus, IacRunTrigger } from "../models/iac-run";
import { IacRunJob } from "../models/iac-run-job";
import { IacStack } from "../models/iac-stack";
import { IacStateVersion } from "../models/iac-state-version";
import { IacVariable } from "../models/iac-variable";
import { IacVcsConnection } from "../models/iac-vcs-connection";

// A stack is always named together with its project: permissions are checked on the project, so every read and
// write of a stack's data filters on both.
export type TIacStackRef = { projectId: string; stackId: string };
// A project's own variables (`stackId` null) or one stack's.
export type TIacVariableScope = { projectId: string; stackId: string | null };

// Every transaction that reads a stack's lock or state pointer in order to change either takes this first, before
// reading.
export const iacStackLock = (stackId: string) => `iac-stack:${stackId}`;
// Guards what a project holds as a whole: its executor, its repository connection and how many stacks it has. A
// transaction that needs both takes this one before a stack's.
export const iacProjectLock = (projectId: string) => `iac-project:${projectId}`;
// Separate from the stack lock, so saving a variable never waits on a run.
export const iacVariablesLock = ({ projectId, stackId }: TIacVariableScope) => `iac-variables:${stackId ?? projectId}`;

// Separate from the stack lock, so saving credentials never waits on a run.
export const iacCloudCredentialLock = ({ projectId, stackId }: TIacVariableScope) =>
  `iac-cloud-credential:${stackId ?? projectId}`;

export type TIacExecutorAssignment = { projectId: string; orgId: string; executorId: string };

export type TIacProjectSettingsStore = {
  findByProjectId(projectId: string, options?: TReadOptions): Promise<IacProjectSettings | null>;
  // The projects whose runs execute on one of the gateways, or one of the pools; executorId is the matching one.
  listByExecutors(
    input: { column: "gatewayId" | "gatewayPoolId"; ids: string[] },
    options?: TReadOptions
  ): Promise<TIacExecutorAssignment[]>;
  insert(projectSettings: IacProjectSettings): Promise<void>;
  save(projectSettings: IacProjectSettings): Promise<void>;
};

export type TIacStackStore = {
  findById(ref: TIacStackRef, options?: TReadOptions): Promise<IacStack | null>;
  listByProjectId(projectId: string, options?: TReadOptions): Promise<IacStack[]>;
  countByProjectId(projectId: string): Promise<number>;
  // Insert and save throw StateConflictError when the project already has a stack with that name.
  insert(stack: IacStack): Promise<void>;
  save(stack: IacStack): Promise<void>;
  // Deletes the stack's runs, state versions and variables with it.
  delete(stack: IacStack): Promise<void>;
};

export type TIacVariableStore = {
  listByScope(scope: TIacVariableScope, options?: TReadOptions): Promise<IacVariable[]>;
  // The project's variables and the stack's own, which is everything a run of the stack can receive.
  listForStack(ref: TIacStackRef, options?: TReadOptions): Promise<IacVariable[]>;
  findById(scope: TIacVariableScope, id: string, options?: TReadOptions): Promise<IacVariable | null>;
  countByScope(scope: TIacVariableScope): Promise<number>;
  // The stored size of the scope's values, which is a little more than their plaintext.
  totalValueBytesByScope(scope: TIacVariableScope, exceptId?: string): Promise<number>;
  // Throws StateConflictError when the scope already has a variable with that key and category.
  insert(variable: IacVariable): Promise<void>;
  save(variable: IacVariable): Promise<void>;
  delete(variable: IacVariable): Promise<void>;
};

export type TIacRunPlan = { encryptedPlanFile: Buffer; encryptedPlanReview: Buffer };

export type TIacRunStore = {
  findById(ref: TIacStackRef, id: string, options?: TReadOptions): Promise<IacRun | null>;
  list(
    input: TIacStackRef & { statuses?: IacRunStatus[]; limit: number; offset: number },
    options?: TReadOptions
  ): Promise<{ runs: IacRun[]; totalCount: number }>;
  findLastApplied(ref: TIacStackRef, options?: TReadOptions): Promise<IacRun | null>;
  // The most recent run of each of the project's stacks that has one.
  listLatestByProjectId(projectId: string, options?: TReadOptions): Promise<IacRun[]>;
  // Pull-request runs are counted apart from the rest, so a busy pull request never keeps a push or manual run out.
  countActive(input: { stackId: string; isPullRequest?: boolean }): Promise<number>;
  listActiveForPullRequest(input: { stackId: string; pullRequestNumber: number }): Promise<IacRun[]>;
  // An unfinished run a webhook already started for this commit, so a redelivered event starts nothing new.
  findActiveForCommit(input: { stackId: string; trigger: IacRunTrigger; commitSha: string }): Promise<IacRun | null>;
  insert(run: IacRun): Promise<void>;
  save(run: IacRun): Promise<void>;
  savePlan(runId: string, plan: TIacRunPlan): Promise<void>;
  findPlan(runId: string, options?: TReadOptions): Promise<TIacRunPlan | null>;
  // Only the review, which a run page polls: the binary plan file can be tens of megabytes.
  findPlanReview(runId: string, options?: TReadOptions): Promise<Buffer | null>;
  hasPlan(runId: string): Promise<boolean>;
};

export type TIacExecutorScope = { gatewayId: string; gatewayPoolIds: string[] };

export type TIacRunJobStore = {
  // Locks the row for the rest of the transaction.
  findByIdForUpdate(id: string): Promise<IacRunJob | null>;
  findById(id: string, options?: TReadOptions): Promise<IacRunJob | null>;
  listByRunId(runId: string, options?: TReadOptions): Promise<IacRunJob[]>;
  // Queued jobs this executor may run and that their stack's lock does not hold back, speculative plans after the
  // rest and each group oldest first. A plain read: the caller re-reads each under the stack lock before claiming it.
  findClaimable(scope: TIacExecutorScope, limit: number): Promise<IacRunJob[]>;
  findWithExpiredLease(now: Date, limit: number): Promise<IacRunJob[]>;
  insert(job: IacRunJob): Promise<void>;
  save(job: IacRunJob): Promise<void>;
  // Writes only the lease and, if `job` asks for one, a cancel request, and only while the job is still running
  // under the same claim with an unexpired lease. Null when it is not. Needs no stack lock: it can never undo a
  // status or a cancel request another writer saved.
  renewLease(job: IacRunJob, now: Date): Promise<IacRunJob | null>;
  // The encrypted cloud credentials issued to the jobs of a run, one entry per job that was issued any.
  listIssuedSecrets(
    scope: { stackId: string; since: Date },
    options?: TReadOptions
  ): Promise<{ jobId: string; encryptedSecrets: Buffer }[]>;
  saveIssuedSecrets(jobId: string, encryptedSecrets: Buffer, previous: Buffer | null): Promise<boolean>;
  clearIssuedSecretsBefore(stackId: string, before: Date): Promise<void>;
};

export type TIacRunLogChunk = { id: string; jobId: string; encryptedChunk: Buffer };

export type TIacRunLogStore = {
  append(jobId: string, encryptedChunk: Buffer): Promise<void>;
  sizeByJobId(jobId: string): Promise<number>;
  listByRunId(
    input: { runId: string; afterId: string | null; limit: number },
    options?: TReadOptions
  ): Promise<TIacRunLogChunk[]>;
};

export type TIacStateVersionStore = {
  findById(ref: TIacStackRef, id: string, options?: TReadOptions): Promise<IacStateVersion | null>;
  findLatestVersionNumber(stackId: string): Promise<number>;
  list(
    input: TIacStackRef & { limit: number; offset: number },
    options?: TReadOptions
  ): Promise<{ versions: IacStateVersion[]; totalCount: number }>;
  findEncryptedState(id: string, options?: TReadOptions): Promise<Buffer | null>;
  // Null for a version written before summaries were stored.
  findEncryptedSummary(id: string, options?: TReadOptions): Promise<Buffer | null>;
  insert(version: IacStateVersion, encrypted: { state: Buffer; summary: Buffer }): Promise<void>;
};

// One event is checked against at most this many projects, so no more than this can track one repository.
export const IAC_MAX_PROJECTS_PER_REPOSITORY = 100;
// With the limit above, what bounds the runs one event can start.
export const IAC_MAX_STACKS_PER_PROJECT = 200;

export type TIacVcsConnectionStore = {
  findByProjectId(projectId: string, options?: TReadOptions): Promise<IacVcsConnection | null>;
  // Every project tracking the repository. GitHub compares repository names without case.
  findByRepository(repository: string, options?: TReadOptions): Promise<IacVcsConnection[]>;
  countByRepository(repository: string, options?: TReadOptions): Promise<number>;
  insert(connection: IacVcsConnection): Promise<void>;
  save(connection: IacVcsConnection): Promise<void>;
  delete(connection: IacVcsConnection): Promise<void>;
};

export type TIacCloudCredentialStore = {
  findByScope(scope: TIacVariableScope, options?: TReadOptions): Promise<IacCloudCredential | null>;
  // The project's credential and the stack's own, whichever exist.
  listForStack(ref: TIacStackRef, options?: TReadOptions): Promise<IacCloudCredential[]>;
  insert(credential: IacCloudCredential): Promise<void>;
  save(credential: IacCloudCredential): Promise<void>;
  delete(credential: IacCloudCredential): Promise<void>;
};

export type TIacStores = {
  projectSettingsStore: TIacProjectSettingsStore;
  stackStore: TIacStackStore;
  variableStore: TIacVariableStore;
  runStore: TIacRunStore;
  runJobStore: TIacRunJobStore;
  runLogStore: TIacRunLogStore;
  stateVersionStore: TIacStateVersionStore;
  vcsConnectionStore: TIacVcsConnectionStore;
  cloudCredentialStore: TIacCloudCredentialStore;
  locks: TStoreLocks;
};

export type TIacClock = { now(): Date };
