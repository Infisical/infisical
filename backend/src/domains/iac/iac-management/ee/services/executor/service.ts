import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { IacCloudCredential } from "../../models/iac-cloud-credential";
import { IAC_PLAN_MAX_BYTES, IacPlanDocument } from "../../models/iac-plan-document";
import { IacPlanReview } from "../../models/iac-plan-review";
import { IacPlanOutcome, IacRun, IacRunKind } from "../../models/iac-run";
import { IacRunJob, IacRunJobType } from "../../models/iac-run-job";
import { IacEngine, TIacEngineLock } from "../../models/iac-stack";
import { IacStateDocument } from "../../models/iac-state-document";
import { IacStateVersion } from "../../models/iac-state-version";
import { IacVariableCategory } from "../../models/iac-variable";
import {
  TIacClock,
  TIacCloudCredentialStore,
  TIacExecutorScope,
  TIacRunJobStore,
  TIacRunStore,
  TIacStackRef,
  TIacStackStore,
  TIacStateVersionStore,
  TIacStores,
  TIacVariableStore
} from "../dependencies";
import { decryptManyWithProjectKey, decryptWithProjectKey, encryptWithProjectKey } from "../helpers/project-cipher";
import { endRun, findRunOrThrow, lockStack, lockStackIfExists } from "../helpers/run-lifecycle";
import {
  collectIssuedSecrets,
  collectSensitiveVariableValues,
  effectiveVariables,
  mergeMaskedValues,
  parseIssuedSecrets,
  serializeIssuedSecrets
} from "../helpers/sensitive-values";

const CLAIM_CANDIDATES = 10;
const EXPIRED_LEASES_PER_SWEEP = 100;
const MAX_LOG_CHUNK_BYTES = 256 * 1024;
const MAX_ISSUED_SECRET_SAVE_ATTEMPTS = 5;
// A run controls what it prints, so what one job may store is bounded. Past it the run continues unlogged.
const MAX_JOB_LOG_BYTES = 64 * 1024 * 1024;
const LOG_LIMIT_NOTICE = `\n[The log reached the ${MAX_JOB_LOG_BYTES / (1024 * 1024)} MB limit. Later output was not kept.]\n`;
const MAX_ERROR_MESSAGE_LENGTH = 2000;

export type TIacJobSpec = {
  jobId: string;
  runId: string;
  projectId: string;
  stackId: string;
  type: IacRunJobType;
  isSpeculative: boolean;
  isDestroy: boolean;
  engine: IacEngine;
  engineVersion: string;
  customImage: string | null;
  customCommand: string | null;
  workingDirectory: string;
  leaseSeconds: number;
  // How long the job may run from its claim. The executor stops it then even if it cannot reach Infisical.
  maxDurationSeconds: number;
};

export type TIacJobVariable = {
  key: string;
  value: string;
  category: IacVariableCategory;
  isSensitive: boolean;
  isHcl: boolean;
};

export type TIacJobCloudCredential = {
  projectId: string;
  stackId: string;
  runId: string;
  jobId: string;
  jobType: IacRunJobType;
  // The plan connection for a plan job when the credential names one.
  appConnectionId: string;
  region: string;
  sessionDurationSeconds: number;
};

export type TIacJobSource = { projectId: string; repository: string | null; branch: string; commitSha: string };

export type TIacJobResult = { exitCode: number; errorMessage?: string };

export type TIacExecutorService = {
  // Null when nothing is waiting for this executor.
  claimJob(scope: TIacExecutorScope): Promise<{ token: string; spec: TIacJobSpec } | null>;
  // Renews the lease. The executor stops the run when `cancelRequested` comes back true.
  heartbeat(token: string): Promise<{ cancelRequested: boolean }>;
  appendLogs(token: string, chunk: Buffer): Promise<{ cancelRequested: boolean }>;
  getSource(token: string): Promise<TIacJobSource>;
  getVariables(token: string): Promise<TIacJobVariable[]>;
  // The cloud credential the job's stack runs with, or null when neither the stack nor its project has one.
  getCloudCredential(token: string): Promise<TIacJobCloudCredential | null>;
  // Remembers credentials issued to the job until its run ends, so they are masked in what the run uploads.
  recordIssuedSecrets(token: string, values: string[]): Promise<void>;
  // Refuses a token that is not a running job's, for a route to call before it reads a large body.
  assertActiveJob(token: string): Promise<void>;
  uploadPlan(token: string, plan: { planFile: Buffer; planJson: Buffer }): Promise<void>;
  getPlanFile(token: string): Promise<Buffer>;
  reportResult(token: string, result: TIacJobResult): Promise<IacRun>;
  // Null when the stack has no state yet.
  getState(token: string): Promise<Buffer | null>;
  writeState(token: string, input: { state: Buffer; engineLockId: string | null }): Promise<void>;
  // Returns the engine lock already held by someone else, or null when the lock was taken.
  lockState(token: string, lock: { id: string; info: Record<string, unknown> }): Promise<TIacEngineLock | null>;
  unlockState(token: string): Promise<void>;
  // Ends every job whose executor stopped renewing its lease, and with it the run. Returns the runs that ended.
  expireLeases(): Promise<IacRun[]>;
};

// A job is read moments after it was claimed and state moments after it was written, before a replica has them.
const FRESH = { readFrom: ReadFrom.Primary };

const refOf = (job: IacRunJob): TIacStackRef => ({ projectId: job.projectId, stackId: job.stackId });

const truncate = (message: string) => message.slice(0, MAX_ERROR_MESSAGE_LENGTH);

export class IacExecutorService implements TIacExecutorService {
  constructor(
    private readonly stackStore: TIacStackStore,
    private readonly runStore: TIacRunStore,
    private readonly runJobStore: TIacRunJobStore,
    private readonly variableStore: TIacVariableStore,
    private readonly stateVersionStore: TIacStateVersionStore,
    private readonly cloudCredentialStore: TIacCloudCredentialStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly clock: TIacClock
  ) {}

  async claimJob(scope: TIacExecutorScope): Promise<{ token: string; spec: TIacJobSpec } | null> {
    const candidates = await this.runJobStore.findClaimable(scope, CLAIM_CANDIDATES);
    for (const candidate of candidates) {
      // eslint-disable-next-line no-await-in-loop -- one candidate at a time: the first that can be claimed wins
      const claimed = await this.tryClaim(candidate, scope);
      if (claimed) return claimed;
    }
    return null;
  }

  // The candidate list is a plain read, so everything it implied is checked again here under the stack's lock:
  // another executor may have claimed the job, or another run may have taken the lock, since.
  private async tryClaim(candidate: IacRunJob, scope: TIacExecutorScope) {
    return this.transactionRunner.run(async ({ stores }) => {
      // The stack may have been deleted since the candidates were read, which is no reason to fail the claim.
      const stack = await lockStackIfExists(stores, refOf(candidate));
      if (!stack) return null;
      const job = await stores.runJobStore.findById(candidate.id);
      if (!job?.isQueued) return null;
      // Read inside the transaction, so an executor changed before it began is seen. One changed during it is the
      // same as one changed just after the claim: the job this gateway was given finishes on it.
      const projectSettings = await stores.projectSettingsStore.findByProjectId(job.projectId);
      if (!projectSettings?.mayBeRunBy(scope)) return null;

      const run = await findRunOrThrow(stores, refOf(job), job.runId);
      const now = this.clock.now();
      if (!job.isSpeculative) {
        if (!stack.canBeLockedByRun(run.id)) return null;
        // An apply only ever runs while its run still holds the lock from its plan.
        if (job.type === IacRunJobType.Apply && !stack.isHeldByRun(run.id)) return null;
        stack.lockForRun(run.id, now);
        await stores.stackStore.save(stack);
      }
      if (job.type === IacRunJobType.Plan) {
        run.startPlanning(now);
        await stores.runStore.save(run);
      }
      const token = job.claim(scope.gatewayId, now);
      await stores.runJobStore.save(job);

      const record = run.toJSON();
      const spec: TIacJobSpec = {
        jobId: job.id,
        runId: run.id,
        projectId: job.projectId,
        stackId: job.stackId,
        type: job.type,
        isSpeculative: job.isSpeculative,
        isDestroy: run.kind === IacRunKind.Destroy,
        engine: record.engine,
        engineVersion: record.engineVersion,
        customImage: record.customImage,
        customCommand: record.customCommand,
        workingDirectory: record.workingDirectory,
        leaseSeconds: Math.round((job.toJSON().leaseExpiresAt!.getTime() - now.getTime()) / 1000),
        maxDurationSeconds: job.maxDurationSeconds
      };
      return { token, spec };
    });
  }

  async heartbeat(token: string): Promise<{ cancelRequested: boolean }> {
    // No stack lock: every running job calls this about once a second with its logs, and waiting for a lock held
    // by a slow state write would tie up a database connection per call. The conditional update is what keeps this
    // from racing the sweep that expires leases.
    const job = await this.authenticate(token);
    const now = this.clock.now();
    job.renewLease(now);
    const renewed = await this.runJobStore.renewLease(job, now);
    if (!renewed) {
      throw new AuthenticationRefusedError({ message: "This job is no longer running or its lease has expired" });
    }
    return { cancelRequested: renewed.isCancelRequested };
  }

  async appendLogs(token: string, chunk: Buffer): Promise<{ cancelRequested: boolean }> {
    if (chunk.length > MAX_LOG_CHUNK_BYTES) {
      throw new RuleViolationError({ message: `A log chunk cannot be larger than ${MAX_LOG_CHUNK_BYTES / 1024} KB` });
    }
    const job = await this.authenticate(token);
    if (chunk.length > 0) {
      const stored = await this.transactionRunner.run(({ stores }) => stores.runLogStore.sizeByJobId(job.id));
      if (stored < MAX_JOB_LOG_BYTES) {
        const isLast = stored + chunk.length >= MAX_JOB_LOG_BYTES;
        const kept = isLast ? Buffer.concat([chunk, Buffer.from(LOG_LIMIT_NOTICE)]) : chunk;
        const encrypted = await encryptWithProjectKey(this.kmsDataKeyService, job.projectId, kept);
        await this.transactionRunner.run(({ stores }) => stores.runLogStore.append(job.id, encrypted));
      }
    }
    return this.heartbeat(token);
  }

  async getSource(token: string): Promise<TIacJobSource> {
    const job = await this.authenticate(token);
    const run = await this.runStore.findById(refOf(job), job.runId, FRESH);
    if (!run) throw new AuthenticationRefusedError({ message: "This job's run no longer exists" });
    const { repository, branch, commitSha } = run.toJSON();
    return { projectId: job.projectId, repository, branch, commitSha };
  }

  async assertActiveJob(token: string): Promise<void> {
    await this.authenticate(token);
  }

  async getVariables(token: string): Promise<TIacJobVariable[]> {
    const job = await this.authenticate(token);
    const variables = effectiveVariables(await this.variableStore.listForStack(refOf(job), FRESH));
    const values = await decryptManyWithProjectKey(
      this.kmsDataKeyService,
      job.projectId,
      variables.map((variable) => variable.encryptedValue)
    );
    return variables.map((variable, index) => ({
      key: variable.key,
      value: values[index].toString("utf8"),
      category: variable.category,
      isSensitive: variable.isSensitive,
      isHcl: variable.isHcl
    }));
  }

  async getCloudCredential(token: string): Promise<TIacJobCloudCredential | null> {
    const job = await this.authenticate(token);
    const credential = IacCloudCredential.effectiveFor(await this.cloudCredentialStore.listForStack(refOf(job), FRESH));
    if (!credential) return null;
    return {
      projectId: job.projectId,
      stackId: job.stackId,
      runId: job.runId,
      jobId: job.id,
      jobType: job.type,
      appConnectionId: credential.connectionIdFor(job.type),
      region: credential.region,
      sessionDurationSeconds: credential.sessionDurationSeconds
    };
  }

  async recordIssuedSecrets(token: string, values: string[]): Promise<void> {
    const job = await this.authenticate(token);
    const { jobId, secret } = IacExecutorService.parse(token);
    // A job that asks for its variables again was issued new credentials, and may already have used the earlier ones,
    // so the list only grows. Two requests of one job can overlap: a save that finds the list changed since it was
    // read starts over instead of dropping what the other request stored.
    for (let attempt = 0; attempt < MAX_ISSUED_SECRET_SAVE_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- each attempt reads what the one before it lost to
      if (await this.saveIssuedSecrets(job, jobId, secret, values)) return;
    }
    throw new RuleViolationError({
      message: "The credentials issued to this run could not be recorded. Start the run again."
    });
  }

  private async saveIssuedSecrets(job: IacRunJob, jobId: string, secret: string, values: string[]): Promise<boolean> {
    const stored = (await this.runJobStore.listIssuedSecrets(job.runId, FRESH)).find((entry) => entry.jobId === jobId);
    const earlier = stored
      ? parseIssuedSecrets(await decryptWithProjectKey(this.kmsDataKeyService, job.projectId, stored.encryptedSecrets))
      : [];
    const encryptedSecrets = await encryptWithProjectKey(
      this.kmsDataKeyService,
      job.projectId,
      serializeIssuedSecrets([...new Set([...earlier, ...values])])
    );
    return this.transactionRunner.run(async ({ stores }) => {
      await lockStack(stores, refOf(job));
      await this.authenticateWith(stores.runJobStore, jobId, secret);
      return stores.runJobStore.saveIssuedSecrets(jobId, encryptedSecrets, stored?.encryptedSecrets ?? null);
    });
  }

  // Stored sensitive variables and the cloud credentials issued to the run's jobs: what its plan and state must not
  // show. An apply can carry a value its plan read, so every job of the run counts.
  private async maskedValuesFor(job: IacRunJob): Promise<string[]> {
    const [variables, issued] = await Promise.all([
      collectSensitiveVariableValues(this.variableStore, this.kmsDataKeyService, refOf(job), FRESH),
      collectIssuedSecrets(
        this.runJobStore,
        this.kmsDataKeyService,
        { projectId: job.projectId, runId: job.runId },
        FRESH
      )
    ]);
    return mergeMaskedValues(variables, ...issued.map(({ values }) => values));
  }

  async uploadPlan(token: string, { planFile, planJson }: { planFile: Buffer; planJson: Buffer }): Promise<void> {
    const job = await this.authenticate(token);
    if (job.type !== IacRunJobType.Plan) {
      throw new RuleViolationError({ message: "Only a plan job can upload a plan" });
    }
    if (planFile.length + planJson.length > IAC_PLAN_MAX_BYTES) {
      throw new RuleViolationError({
        message: `The plan is larger than the ${IAC_PLAN_MAX_BYTES / (1024 * 1024)} MB limit`
      });
    }
    // Decrypting runs before the transaction. The plan is parsed, checked and reduced to its review with no await in
    // between, so the parsed plan is garbage before the next await and only the small review is held from here on.
    const sensitiveValues = await this.maskedValuesFor(job);
    const plan = IacPlanDocument.parse(planJson);
    plan.assertWithinStateLimit();
    const review = plan.review(sensitiveValues).serialize();
    const [encryptedPlanFile, encryptedPlanReview] = await Promise.all([
      encryptWithProjectKey(this.kmsDataKeyService, job.projectId, planFile),
      encryptWithProjectKey(this.kmsDataKeyService, job.projectId, review)
    ]);
    const { jobId, secret } = IacExecutorService.parse(token);
    await this.transactionRunner.run(async ({ stores }) => {
      await lockStack(stores, refOf(job));
      await this.authenticateWith(stores.runJobStore, jobId, secret);
      // A run is planned once; a second upload would only replace what a reviewer may already be reading.
      if (await stores.runStore.hasPlan(job.runId)) {
        throw new StateConflictError({ message: "This run's plan was already uploaded" });
      }
      await stores.runStore.savePlan(job.runId, { encryptedPlanFile, encryptedPlanReview });
    });
  }

  async getPlanFile(token: string): Promise<Buffer> {
    const job = await this.authenticate(token);
    if (job.type !== IacRunJobType.Apply) {
      throw new RuleViolationError({ message: "Only an apply job can download the plan" });
    }
    const plan = await this.runStore.findPlan(job.runId, FRESH);
    if (!plan) throw new StateConflictError({ message: "This run has no saved plan" });
    return decryptWithProjectKey(this.kmsDataKeyService, job.projectId, plan.encryptedPlanFile);
  }

  async reportResult(token: string, result: TIacJobResult): Promise<IacRun> {
    const { jobId, secret } = IacExecutorService.parse(token);
    const peek = await this.authenticate(token);
    const encryptedReview =
      peek.type === IacRunJobType.Plan ? await this.runStore.findPlanReview(peek.runId, FRESH) : null;
    const planReview = encryptedReview
      ? IacPlanReview.parse(await decryptWithProjectKey(this.kmsDataKeyService, peek.projectId, encryptedReview))
      : null;

    return this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, refOf(peek));
      const job = await this.authenticateWith(stores.runJobStore, jobId, secret);
      const run = await findRunOrThrow(stores, refOf(job), job.runId);
      const now = this.clock.now();
      const wasCancelRequested = job.isCancelRequested;
      stack.releaseEngineLock(run.id);

      // An apply that completed despite the request did change the infrastructure, so it is recorded as applied.
      const completedApply = job.type === IacRunJobType.Apply && result.exitCode === 0;
      if (wasCancelRequested && !completedApply && job.wasStoppedAtDeadline) {
        run.fail(job.timeoutMessage, now);
        await endRun(stores, { stack, run, now, jobOutcome: "fail" });
        return run;
      }
      if (wasCancelRequested && !completedApply) {
        job.cancel(now);
        await stores.runJobStore.save(job);
        run.cancel(now);
        await endRun(stores, { stack, run, now, jobOutcome: "cancel" });
        return run;
      }

      job.finish(result.exitCode, now);
      await stores.runJobStore.save(job);

      if (result.exitCode !== 0) {
        run.fail(truncate(result.errorMessage || `The ${job.type} exited with code ${result.exitCode}`), now);
        await endRun(stores, { stack, run, now, jobOutcome: "fail" });
        return run;
      }

      if (job.type === IacRunJobType.Apply) {
        run.finishApply(now);
        await endRun(stores, { stack, run, now, jobOutcome: "fail" });
        return run;
      }

      if (!planReview) {
        run.fail("The plan finished without uploading its result", now);
        await endRun(stores, { stack, run, now, jobOutcome: "fail" });
        return run;
      }
      const outcome = run.finishPlan({
        changes: planReview.changes,
        needsApply: planReview.needsApply,
        baseStateVersionId: stack.currentStateVersionId,
        now
      });
      if (outcome === IacPlanOutcome.Finished) {
        await endRun(stores, { stack, run, now, jobOutcome: "fail" });
        return run;
      }
      await stores.runStore.save(run);
      await stores.stackStore.save(stack);
      if (outcome === IacPlanOutcome.Apply) {
        await stores.runJobStore.insert(
          IacRunJob.create({
            runId: run.id,
            projectId: run.projectId,
            stackId: run.stackId,
            type: IacRunJobType.Apply,
            isSpeculative: false,
            now
          })
        );
      }
      return run;
    });
  }

  async getState(token: string): Promise<Buffer | null> {
    const job = await this.authenticate(token);
    const stack = await this.stackStore.findById(refOf(job), FRESH);
    if (!stack?.currentStateVersionId) return null;
    const encrypted = await this.stateVersionStore.findEncryptedState(stack.currentStateVersionId, FRESH);
    return encrypted ? decryptWithProjectKey(this.kmsDataKeyService, job.projectId, encrypted) : null;
  }

  async writeState(token: string, { state, engineLockId }: { state: Buffer; engineLockId: string | null }) {
    const { jobId, secret } = IacExecutorService.parse(token);
    const peek = await this.authenticate(token);
    IacExecutorService.assertMayWriteState(peek);
    const secrets = await this.maskedValuesFor(peek);
    const document = IacStateDocument.readForStorage(state, { importing: false, secrets });
    const [encryptedState, encryptedSummary] = await Promise.all([
      encryptWithProjectKey(this.kmsDataKeyService, peek.projectId, state),
      encryptWithProjectKey(this.kmsDataKeyService, peek.projectId, document.summary.serialize())
    ]);

    await this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, refOf(peek));
      // Re-read under the lock: this is the check that keeps an expired or force-unlocked run from writing.
      const job = await this.authenticateWith(stores.runJobStore, jobId, secret);
      IacExecutorService.assertMayWriteState(job);

      const currentId = stack.currentStateVersionId;
      const current = currentId ? await stores.stateVersionStore.findById(refOf(job), currentId) : null;
      // The engine writes the same state more than once during an apply.
      if (current?.checksum === document.checksum) {
        stack.assertHeldByRun(job.runId);
        return;
      }
      const version = IacStateVersion.create({
        projectId: job.projectId,
        stackId: job.stackId,
        previousVersion: await stores.stateVersionStore.findLatestVersionNumber(job.stackId),
        runId: job.runId,
        createdByUserId: null,
        checksum: document.checksum,
        lineage: document.lineage,
        resourceCount: document.resourceCount,
        sizeBytes: document.sizeBytes,
        now: this.clock.now()
      });
      stack.recordStateFromRun({ runId: job.runId, stateVersionId: version.id, engineLockId });
      await stores.stateVersionStore.insert(version, { state: encryptedState, summary: encryptedSummary });
      await stores.stackStore.save(stack);
    });
  }

  async lockState(token: string, lock: { id: string; info: Record<string, unknown> }) {
    const { jobId, secret } = IacExecutorService.parse(token);
    const peek = await this.authenticate(token);
    return this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, refOf(peek));
      const job = await this.authenticateWith(stores.runJobStore, jobId, secret);
      // A speculative plan holds no stack lock, so it has nothing to lock: it reads state and writes none.
      if (job.isSpeculative) return null;
      const conflict = stack.acquireEngineLock(job.runId, lock.id, lock.info);
      if (!conflict) await stores.stackStore.save(stack);
      return conflict;
    });
  }

  async unlockState(token: string): Promise<void> {
    const { jobId, secret } = IacExecutorService.parse(token);
    const peek = await this.authenticate(token);
    await this.transactionRunner.run(async ({ stores }) => {
      const stack = await lockStack(stores, refOf(peek));
      const job = await this.authenticateWith(stores.runJobStore, jobId, secret);
      stack.releaseEngineLock(job.runId);
      await stores.stackStore.save(stack);
    });
  }

  async expireLeases(): Promise<IacRun[]> {
    const expired = await this.runJobStore.findWithExpiredLease(this.clock.now(), EXPIRED_LEASES_PER_SWEEP);
    const ended: IacRun[] = [];
    for (const candidate of expired) {
      // eslint-disable-next-line no-await-in-loop -- each stack is its own short transaction
      const run = await this.transactionRunner.run(async ({ stores }) => {
        // A stack deleted since the scan took its jobs with it, which is no reason to stop the sweep.
        const stack = await lockStackIfExists(stores, refOf(candidate));
        if (!stack) return null;
        // The row lock orders this against a heartbeat's conditional renewal: one that lands first is seen here, and one
        // that waits finds the job no longer running.
        const job = await stores.runJobStore.findByIdForUpdate(candidate.id);
        const now = this.clock.now();
        // Renewed or finished between the scan and the lock.
        if (!job?.isLeaseExpired(now)) return null;
        const found = await findRunOrThrow(stores, refOf(job), job.runId);
        const advice =
          job.type === IacRunJobType.Apply
            ? "Some resources may have been changed: review the state before starting another run."
            : "Start the run again.";
        found.fail(
          job.isPastDeadline(now)
            ? job.timeoutMessage
            : `The executor stopped reporting during the ${job.type}. ${advice}`,
          now
        );
        await endRun(stores, { stack, run: found, now, jobOutcome: "fail" });
        return found;
      });
      if (run) ended.push(run);
    }
    return ended;
  }

  private static assertMayWriteState(job: IacRunJob): void {
    if (job.isSpeculative || job.type !== IacRunJobType.Apply) {
      throw new RuleViolationError({ message: "Only an apply can write the stack's state" });
    }
  }

  private static parse(token: string) {
    const parsed = IacRunJob.parseToken(token);
    if (!parsed) throw new AuthenticationRefusedError({ message: "Invalid job token" });
    return parsed;
  }

  private authenticate(token: string): Promise<IacRunJob> {
    const { jobId, secret } = IacExecutorService.parse(token);
    return this.authenticateWith(this.runJobStore, jobId, secret);
  }

  // The same refusal whether the job is unknown or the secret is wrong, so a token cannot be used to probe for jobs.
  private async authenticateWith(store: TIacRunJobStore, jobId: string, secret: string): Promise<IacRunJob> {
    const job = await store.findById(jobId, FRESH);
    if (!job || !job.matchesSecret(secret)) throw new AuthenticationRefusedError({ message: "Invalid job token" });
    job.assertActive(this.clock.now());
    return job;
  }
}
