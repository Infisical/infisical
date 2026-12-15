import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { IacProjectSettings } from "../models/iac-project-settings";
import { IacRun, IacRunStatus, IacRunTrigger } from "../models/iac-run";
import { IacRunJob } from "../models/iac-run-job";
import { IacStateVersion } from "../models/iac-state-version";
import { IacVariable } from "../models/iac-variable";
import { IacVcsConnection } from "../models/iac-vcs-connection";

// Every transaction that reads the settings lock or the state pointer in order to change either takes this first,
// before reading. It is the one lock of the domain, so there is no lock order to get wrong.
export const iacProjectLock = (projectId: string) => `iac-project:${projectId}`;
// Separate from the project lock, so saving a variable never waits on a run.
export const iacVariablesLock = (projectId: string) => `iac-variables:${projectId}`;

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

export type TIacVariableStore = {
  listByProjectId(projectId: string, options?: TReadOptions): Promise<IacVariable[]>;
  findById(projectId: string, id: string, options?: TReadOptions): Promise<IacVariable | null>;
  countByProjectId(projectId: string): Promise<number>;
  // The stored size of the project's values, which is a little more than their plaintext.
  totalValueBytesByProjectId(projectId: string, exceptId?: string): Promise<number>;
  // Throws StateConflictError when the project already has a variable with that key and category.
  insert(variable: IacVariable): Promise<void>;
  save(variable: IacVariable): Promise<void>;
  delete(variable: IacVariable): Promise<void>;
};

export type TIacRunPlan = { encryptedPlanFile: Buffer; encryptedPlanReview: Buffer };

export type TIacRunStore = {
  findById(projectId: string, id: string, options?: TReadOptions): Promise<IacRun | null>;
  list(
    input: { projectId: string; statuses?: IacRunStatus[]; limit: number; offset: number },
    options?: TReadOptions
  ): Promise<{ runs: IacRun[]; totalCount: number }>;
  findLastApplied(projectId: string, options?: TReadOptions): Promise<IacRun | null>;
  // Pull-request runs are counted apart from the rest, so a busy pull request never keeps a push or manual run out.
  countActive(input: { projectId: string; isPullRequest: boolean }): Promise<number>;
  listActiveForPullRequest(input: { projectId: string; pullRequestNumber: number }): Promise<IacRun[]>;
  // An unfinished run a webhook already started for this commit, so a redelivered event starts nothing new.
  findActiveForCommit(input: { projectId: string; trigger: IacRunTrigger; commitSha: string }): Promise<IacRun | null>;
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
  // Queued jobs this executor may run and that the project lock does not hold back, speculative plans after the
  // rest and each group oldest first. A plain read: the caller re-reads each under the project lock before claiming it.
  findClaimable(scope: TIacExecutorScope, limit: number): Promise<IacRunJob[]>;
  findWithExpiredLease(now: Date, limit: number): Promise<IacRunJob[]>;
  insert(job: IacRunJob): Promise<void>;
  save(job: IacRunJob): Promise<void>;
  // Writes only the lease and, if `job` asks for one, a cancel request, and only while the job is still running
  // under the same claim with an unexpired lease. Null when it is not. Needs no project lock: it can never undo a
  // status or a cancel request another writer saved.
  renewLease(job: IacRunJob, now: Date): Promise<IacRunJob | null>;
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
  findById(projectId: string, id: string, options?: TReadOptions): Promise<IacStateVersion | null>;
  findLatestVersionNumber(projectId: string): Promise<number>;
  list(
    input: { projectId: string; limit: number; offset: number },
    options?: TReadOptions
  ): Promise<{ versions: IacStateVersion[]; totalCount: number }>;
  findEncryptedState(id: string, options?: TReadOptions): Promise<Buffer | null>;
  // Null for a version written before summaries were stored.
  findEncryptedSummary(id: string, options?: TReadOptions): Promise<Buffer | null>;
  insert(version: IacStateVersion, encrypted: { state: Buffer; summary: Buffer }): Promise<void>;
};

// One event starts at most this many runs, so no more projects than this can track one repository.
export const IAC_MAX_PROJECTS_PER_REPOSITORY = 100;

export type TIacVcsConnectionStore = {
  findByProjectId(projectId: string, options?: TReadOptions): Promise<IacVcsConnection | null>;
  // Every project tracking the repository. GitHub compares repository names without case.
  findByRepository(repository: string, options?: TReadOptions): Promise<IacVcsConnection[]>;
  countByRepository(repository: string, options?: TReadOptions): Promise<number>;
  insert(connection: IacVcsConnection): Promise<void>;
  save(connection: IacVcsConnection): Promise<void>;
  delete(connection: IacVcsConnection): Promise<void>;
};

export type TIacStores = {
  projectSettingsStore: TIacProjectSettingsStore;
  variableStore: TIacVariableStore;
  runStore: TIacRunStore;
  runJobStore: TIacRunJobStore;
  runLogStore: TIacRunLogStore;
  stateVersionStore: TIacStateVersionStore;
  vcsConnectionStore: TIacVcsConnectionStore;
  locks: TStoreLocks;
};

// Encrypts with the project's key. Never called inside a transaction.
export type TIacCipher = {
  encrypt(projectId: string, plainText: Buffer): Promise<Buffer>;
  decrypt(projectId: string, cipherText: Buffer): Promise<Buffer>;
  decryptMany(projectId: string, cipherTexts: Buffer[]): Promise<Buffer[]>;
};

export type TIacClock = { now(): Date };
