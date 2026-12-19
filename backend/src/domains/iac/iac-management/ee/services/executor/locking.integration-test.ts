import { TableName } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IacRunJobStore } from "../../data-access/iac-run-job-store";
import { IAC_CLOUD_CREDENTIAL_MAX_SESSION_SECONDS } from "../../models/iac-cloud-credential";
import { IacRunKind, IacRunStatus } from "../../models/iac-run";
import { IacRunJobType } from "../../models/iac-run-job";
import { IacManagementEeModule } from "../../module";
import { buildIacManagement, createIacProject, iacPlan, iacState } from "../../testing/build-iac-management";
import { iacStackLock } from "../dependencies";

// Marks a promise the test asserts on later as handled, so a refusal that arrives first is not an unhandled rejection.
const settled = <T>(promise: Promise<T>): Promise<T> => {
  promise.catch(() => undefined);
  return promise;
};

describe("IaC stack locking", () => {
  const h = setupIntegration();

  const setup = async (options: { autoApply?: boolean } = {}) => {
    const iac = await buildIacManagement(h.db);
    const project = await createIacProject(h.db, h.factories, iac, options);
    const { projectId, stackId, admin, scope } = project;
    const start = (kind = IacRunKind.PlanAndApply) =>
      iac.iacRunService.startRun({
        actor: admin,
        projectId,
        stackId,
        kind,
        message: "run",
        branch: "main",
        commitSha: "a".repeat(40)
      });
    const claim = async () => {
      const claimed = await iac.iacExecutorService.claimJob(scope);
      if (!claimed) throw new Error("expected a job to claim");
      return claimed;
    };
    const status = async (runId: string) =>
      (await iac.iacRunService.getRun({ actor: admin, projectId, stackId, runId })).run.status;
    const stack = () => iac.iacStackService.getStack({ actor: admin, projectId, stackId });
    const versions = async () =>
      (await iac.iacStateService.listVersions({ actor: admin, projectId, stackId, limit: 100, offset: 0 })).versions;
    // Plans, and confirms when the project does not auto-apply, leaving a claimed apply job.
    const reachApply = async () => {
      const run = await start();
      const plan = await claim();
      await iac.iacExecutorService.uploadPlan(plan.token, iacPlan());
      await iac.iacExecutorService.reportResult(plan.token, { exitCode: 0 });
      if (!options.autoApply) await iac.iacRunService.confirmRun({ actor: admin, projectId, stackId, runId: run.id });
      const apply = await claim();
      expect(apply.spec.type).toBe(IacRunJobType.Apply);
      return { run, apply };
    };
    const expireLease = (jobId: string) =>
      h
        .db(TableName.IacRunJob)
        .where({ id: jobId })
        .update({ leaseExpiresAt: new Date(Date.now() - 1000) });
    return { iac, ...project, start, claim, status, stack, versions, reachApply, expireLease };
  };

  const lockAndWrite = async (iac: IacManagementEeModule, token: string, serial: number, resources: string[] = []) => {
    const lockId = `engine-${serial}`;
    expect(await iac.iacExecutorService.lockState(token, { id: lockId, info: {} })).toBeNull();
    await iac.iacExecutorService.writeState(token, { state: iacState(serial, resources), engineLockId: lockId });
    await iac.iacExecutorService.unlockState(token);
  };

  test("should hand a queued job to exactly one of many executors claiming at once", async () => {
    // Setup
    const { iac, scope, start } = await setup();
    await start();

    // Action
    const claims = await Promise.all(Array.from({ length: 8 }, () => iac.iacExecutorService.claimJob(scope)));

    // Assert
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  test("should keep a second run queued until the run holding the lock ends", async () => {
    // Setup
    const { iac, start, claim, status, scope, stack } = await setup();
    const first = await start();
    const second = await start();
    const plan = await claim();
    expect(plan.spec.runId).toBe(first.id);

    // Action
    const whileLocked = await iac.iacExecutorService.claimJob(scope);
    await iac.iacExecutorService.uploadPlan(plan.token, iacPlan());
    await iac.iacExecutorService.reportResult(plan.token, { exitCode: 0 });
    const whileAwaitingConfirmation = await iac.iacExecutorService.claimJob(scope);

    // Assert
    expect(whileLocked).toBeNull();
    expect(whileAwaitingConfirmation).toBeNull();
    expect(await status(first.id)).toBe(IacRunStatus.NeedsConfirmation);
    expect(await status(second.id)).toBe(IacRunStatus.Pending);
    expect((await stack()).toJSON().lockedByRunId).toBe(first.id);
  });

  test("should let a speculative plan run while another run holds the lock, without letting it write state", async () => {
    // Setup
    const { iac, start, claim, stack } = await setup();
    const holder = await start();
    await claim();
    const speculative = await start(IacRunKind.Speculative);

    // Action
    const plan = await claim();
    const lockConflict = await iac.iacExecutorService.lockState(plan.token, { id: "engine", info: {} });
    const write = settled(
      iac.iacExecutorService.writeState(plan.token, { state: iacState(1), engineLockId: "engine" })
    );

    // Assert
    expect(plan.spec.runId).toBe(speculative.id);
    expect(lockConflict).toBeNull();
    await expect(write).rejects.toBeInstanceOf(RuleViolationError);
    expect((await stack()).toJSON().lockedByRunId).toBe(holder.id);
    expect((await stack()).currentStateVersionId).toBeNull();
  });

  test("should record one version per distinct state an apply writes and release the lock when it finishes", async () => {
    // Setup
    const { iac, reachApply, status, stack, versions } = await setup();
    const { run, apply } = await reachApply();

    // Action
    await lockAndWrite(iac, apply.token, 1, ["a"]);
    await lockAndWrite(iac, apply.token, 1, ["a"]);
    await lockAndWrite(iac, apply.token, 2, ["a", "b"]);
    await iac.iacExecutorService.reportResult(apply.token, { exitCode: 0 });

    // Assert
    expect(await status(run.id)).toBe(IacRunStatus.Applied);
    expect((await versions()).map((v) => v.version)).toEqual([2, 1]);
    expect((await stack()).lock).toBeNull();
  });

  test("should give concurrent state writes distinct, gapless versions", async () => {
    // Setup
    const { iac, reachApply, versions, stack } = await setup();
    const { apply } = await reachApply();
    await iac.iacExecutorService.lockState(apply.token, { id: "engine", info: {} });

    // Action
    await Promise.all(
      [1, 2, 3, 4, 5].map((serial) =>
        iac.iacExecutorService.writeState(apply.token, {
          state: iacState(serial, [`r${serial}`]),
          engineLockId: "engine"
        })
      )
    );

    // Assert
    const written = await versions();
    expect(written.map((v) => v.version)).toEqual([5, 4, 3, 2, 1]);
    expect((await stack()).currentStateVersionId).toBe(written[0].id);
  });

  test("should end the run and free the lock when the executor stops renewing its lease mid-apply", async () => {
    // Setup
    const { iac, reachApply, expireLease, status, stack, versions } = await setup();
    const { run, apply } = await reachApply();
    await lockAndWrite(iac, apply.token, 1, ["a"]);
    await expireLease(apply.spec.jobId);

    // Action
    const ended = await iac.iacExecutorService.expireLeases();
    const lateWrite = settled(
      iac.iacExecutorService.writeState(apply.token, { state: iacState(2), engineLockId: null })
    );
    const lateResult = settled(iac.iacExecutorService.reportResult(apply.token, { exitCode: 0 }));

    // Assert
    expect(ended.map((r) => r.id)).toContain(run.id);
    expect(await status(run.id)).toBe(IacRunStatus.Errored);
    expect((await stack()).lock).toBeNull();
    await expect(lateWrite).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(lateResult).rejects.toBeInstanceOf(AuthenticationRefusedError);
    expect(await versions()).toHaveLength(1);
  });

  test("should refuse an expired job's write even before the sweep has run", async () => {
    // Setup
    const { iac, reachApply, expireLease, versions } = await setup();
    const { apply } = await reachApply();
    await expireLease(apply.spec.jobId);

    // Action
    const write = settled(iac.iacExecutorService.writeState(apply.token, { state: iacState(1), engineLockId: null }));

    // Assert
    await expect(write).rejects.toBeInstanceOf(AuthenticationRefusedError);
    expect(await versions()).toHaveLength(0);
  });

  test("should not expire a job whose lease was renewed after the sweep found it", async () => {
    // Setup
    const { iac, reachApply, expireLease, status } = await setup();
    const { run, apply } = await reachApply();
    await expireLease(apply.spec.jobId);
    await h
      .db(TableName.IacRunJob)
      .where({ id: apply.spec.jobId })
      .update({ leaseExpiresAt: new Date(Date.now() + 60_000) });

    // Action
    const ended = await iac.iacExecutorService.expireLeases();

    // Assert
    expect(ended.map((r) => r.id)).not.toContain(run.id);
    expect(await status(run.id)).toBe(IacRunStatus.Applying);
  });

  test("should end the holder on force-unlock so its later writes cannot land on a successor's lock", async () => {
    // Setup
    const { iac, admin, projectId, stackId, start, claim, reachApply, status, stack, versions } = await setup({
      autoApply: true
    });
    const { run: first, apply: firstApply } = await reachApply();

    // Action
    const { endedRun } = await iac.iacStackService.forceUnlock({ actor: admin, projectId, stackId });
    const second = await start();
    const secondPlan = await claim();
    const lateWrite = settled(
      iac.iacExecutorService.writeState(firstApply.token, { state: iacState(9), engineLockId: null })
    );
    const lateResult = settled(iac.iacExecutorService.reportResult(firstApply.token, { exitCode: 0 }));

    // Assert
    expect(endedRun?.id).toBe(first.id);
    expect(await status(first.id)).toBe(IacRunStatus.Errored);
    expect(secondPlan.spec.runId).toBe(second.id);
    await expect(lateWrite).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(lateResult).rejects.toBeInstanceOf(AuthenticationRefusedError);
    expect((await stack()).toJSON().lockedByRunId).toBe(second.id);
    expect(await versions()).toHaveLength(0);
  });

  test("should ask the executor to stop a plan that runs past its time limit and record why the run ended", async () => {
    // Setup
    const { iac, start, claim, stack } = await setup();
    const run = await start();
    const plan = await claim();
    await h
      .db(TableName.IacRunJob)
      .where({ id: plan.spec.jobId })
      .update({ claimedAt: new Date(Date.now() - (2 * 60 + 1) * 60 * 1000) });

    // Action
    const { cancelRequested } = await iac.iacExecutorService.heartbeat(plan.token);
    await iac.iacExecutorService.reportResult(plan.token, { exitCode: 143 });

    // Assert
    expect(plan.spec.maxDurationSeconds).toBe(2 * 60 * 60);
    expect(cancelRequested).toBe(true);
    const ended = await h.db(TableName.IacRun).where({ id: run.id }).first();
    expect(ended?.status).toBe(IacRunStatus.Errored);
    expect(ended?.errorMessage).toBe("The plan ran longer than 2 hours and was stopped.");
    expect((await stack()).lock).toBeNull();
  });

  test("should end an apply whose executor does not stop within the grace period after its time limit", async () => {
    // Setup
    const { iac, reachApply } = await setup();
    const { run, apply } = await reachApply();
    await h
      .db(TableName.IacRunJob)
      .where({ id: apply.spec.jobId })
      .update({
        claimedAt: new Date(Date.now() - (6 * 60 + 10) * 60 * 1000),
        leaseExpiresAt: new Date(Date.now() - 1000)
      });

    // Action
    const ended = await iac.iacExecutorService.expireLeases();

    // Assert
    expect(ended.map((r) => r.id)).toContain(run.id);
    const row = await h.db(TableName.IacRun).where({ id: run.id }).first();
    expect(row?.errorMessage).toBe(
      "The apply ran longer than 6 hours and was stopped. Some resources may have been changed: review the state before starting another run."
    );
  });

  test("should keep the lock on a running job until the executor answers a cancel request", async () => {
    // Setup
    const { iac, admin, projectId, stackId, start, claim, status, stack } = await setup();
    const run = await start();
    const plan = await claim();

    // Action
    await iac.iacRunService.cancelRun({ actor: admin, projectId, stackId, runId: run.id });
    const heldAfterRequest = (await stack()).toJSON().lockedByRunId;
    const { cancelRequested } = await iac.iacExecutorService.heartbeat(plan.token);
    await iac.iacExecutorService.reportResult(plan.token, { exitCode: 1 });

    // Assert
    expect(heldAfterRequest).toBe(run.id);
    expect(cancelRequested).toBe(true);
    expect(await status(run.id)).toBe(IacRunStatus.Canceled);
    expect((await stack()).lock).toBeNull();
  });

  test("should hand out a waiting plan before speculative plans queued ahead of it", async () => {
    // Setup
    const { start, claim } = await setup();
    await start(IacRunKind.Speculative);
    await start(IacRunKind.Speculative);
    const run = await start();

    // Action
    const claimed = await claim();

    // Assert
    expect(claimed.spec.runId).toBe(run.id);
  });
  test("should renew a job's lease while another transaction holds the project lock", async () => {
    // Setup
    const { iac, stackId, start, claim } = await setup();
    await start();
    const plan = await claim();

    // Action: a heartbeat that waited for the lock would never answer while it is held here.
    const answer = await h.db.transaction(async (trx) => {
      await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [iacStackLock(stackId)]);
      return Promise.race([
        iac.iacExecutorService.heartbeat(plan.token),
        new Promise((resolve) => {
          setTimeout(() => resolve("waited for the project lock"), 5000);
        })
      ]);
    });

    // Assert
    expect(answer).toEqual({ cancelRequested: false });
  });

  test("should never clear a cancel request or revive an ended job when renewing a lease read before either", async () => {
    // Setup: two copies of the job read before another writer changed it.
    const { iac, admin, projectId, stackId, start, claim } = await setup();
    const store = new IacRunJobStore(singleStoreConnection(h.db));
    const run = await start();
    const plan = await claim();
    const beforeCancel = await store.findById(plan.spec.jobId);
    const beforeEnd = await store.findById(plan.spec.jobId);
    await iac.iacRunService.cancelRun({ actor: admin, projectId, stackId, runId: run.id });

    // Action
    const now = new Date();
    beforeCancel!.renewLease(now);
    const renewed = await store.renewLease(beforeCancel!, now);
    await iac.iacExecutorService.reportResult(plan.token, { exitCode: 1 });
    beforeEnd!.renewLease(now);
    const revived = await store.renewLease(beforeEnd!, now);

    // Assert
    expect(renewed?.isCancelRequested).toBe(true);
    expect(revived).toBeNull();
    expect((await store.findById(plan.spec.jobId))?.isRunning).toBe(false);
  });

  test("should hide credentials issued to a run from its plan review and state, and from a later run while they can be valid", async () => {
    // Setup
    const { iac, admin, projectId, stackId, start, claim, versions } = await setup({ autoApply: true });
    const planSecret = "issued-plan-secret-access-key";
    const applySecret = "issued-apply-session-token";
    const run = await start();
    const plan = await claim();
    await Promise.all(
      [planSecret, "issued-plan-second", "issued-plan-third"].map((value) =>
        iac.iacExecutorService.recordIssuedSecrets(plan.token, [value])
      )
    );
    const jobsHoldingSecrets = async () =>
      (await h.db(TableName.IacRunJob).where({ runId: run.id }).whereNotNull("encryptedIssuedSecrets")).length;

    // Action
    await iac.iacExecutorService.uploadPlan(plan.token, {
      planFile: Buffer.from("plan-file-bytes"),
      planJson: Buffer.from(
        JSON.stringify({
          format_version: "1.2",
          resource_changes: [
            {
              address: "null_resource.leak",
              type: "null_resource",
              change: {
                actions: ["create"],
                before: null,
                after: { triggers: { key: `prefix-${planSecret}`, other: "issued-plan-third" } }
              }
            }
          ]
        })
      )
    });
    await iac.iacExecutorService.reportResult(plan.token, { exitCode: 0 });
    const apply = await claim();
    await iac.iacExecutorService.recordIssuedSecrets(apply.token, [applySecret]);
    const heldWhileRunning = await jobsHoldingSecrets();
    await iac.iacExecutorService.writeState(apply.token, {
      state: iacState(1, [planSecret, applySecret]),
      engineLockId: null
    });
    await iac.iacExecutorService.reportResult(apply.token, { exitCode: 0 });
    const laterRun = await start();
    const laterPlan = await claim();
    await iac.iacExecutorService.uploadPlan(laterPlan.token, {
      planFile: Buffer.from("plan-file-bytes"),
      planJson: Buffer.from(
        JSON.stringify({
          format_version: "1.2",
          resource_changes: [
            {
              address: "null_resource.leak",
              type: "null_resource",
              change: {
                actions: ["update"],
                before: { triggers: { key: applySecret } },
                after: { triggers: { key: "replaced" } }
              }
            }
          ]
        })
      )
    });
    const expired = new Date(Date.now() - (IAC_CLOUD_CREDENTIAL_MAX_SESSION_SECONDS + 60) * 1000);
    await h.db.raw(`ALTER TABLE ?? DISABLE TRIGGER USER`, [TableName.IacRunJob]);
    await h.db.raw(`UPDATE ?? SET "updatedAt" = ? WHERE "runId" = ?`, [TableName.IacRunJob, expired, run.id]);
    await h.db.raw(`ALTER TABLE ?? ENABLE TRIGGER USER`, [TableName.IacRunJob]);
    await iac.iacExecutorService.reportResult(laterPlan.token, { exitCode: 1 });

    // Assert
    const laterChanges = await iac.iacRunService.getPlanChanges({
      actor: admin,
      projectId,
      stackId,
      runId: laterRun.id
    });
    expect(JSON.stringify(laterChanges)).toContain("replaced");
    expect(JSON.stringify(laterChanges)).not.toContain(applySecret);
    const changes = await iac.iacRunService.getPlanChanges({ actor: admin, projectId, stackId, runId: run.id });
    expect(JSON.stringify(changes)).not.toContain(planSecret);
    expect(JSON.stringify(changes)).not.toContain("issued-plan-third");
    const [version] = await versions();
    const summary = await iac.iacStateService.getVersion({
      actor: admin,
      projectId,
      stackId,
      stateVersionId: version.id
    });
    // A resource's name is a label from the configuration, never a value, so only the id is checked.
    const ids = summary.resources.map((resource) => resource.attributes.id);
    expect(ids).toHaveLength(2);
    expect(ids.join()).not.toContain(planSecret);
    expect(ids.join()).not.toContain(applySecret);
    expect(heldWhileRunning).toBe(2);
    expect(await jobsHoldingSecrets()).toBe(0);
  });
});
