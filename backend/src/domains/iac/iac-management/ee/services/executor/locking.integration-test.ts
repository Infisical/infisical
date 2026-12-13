import { ProjectMembershipRole, TableName } from "@app/db/schemas";
import { AuthenticationRefusedError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IacRunKind, IacRunStatus } from "../../models/iac-run";
import { IacRunJobType } from "../../models/iac-run-job";
import { IacManagementEeModule } from "../../module";
import { buildIacManagement, createIacProject, iacPlan, iacState } from "../../testing/build-iac-management";

// Marks a promise the test asserts on later as handled, so a refusal that arrives first is not an unhandled rejection.
const settled = <T>(promise: Promise<T>): Promise<T> => {
  promise.catch(() => undefined);
  return promise;
};

describe("IaC project locking", () => {
  const h = setupIntegration();

  const setup = async (options: { autoApply?: boolean } = {}) => {
    const iac = await buildIacManagement(h.db);
    const project = await createIacProject(h.db, h.factories, iac, options);
    const { projectId, admin, scope } = project;
    const start = (kind = IacRunKind.PlanAndApply) =>
      iac.iacRunService.startRun({
        actor: admin,
        projectId,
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
      (await iac.iacRunService.getRun({ actor: admin, projectId, runId })).run.status;
    const workspace = () => iac.iacWorkspaceService.getWorkspace({ actor: admin, projectId });
    const versions = async () =>
      (await iac.iacStateService.listVersions({ actor: admin, projectId, limit: 100, offset: 0 })).versions;
    // Plans, and confirms when the project does not auto-apply, leaving a claimed apply job.
    const reachApply = async () => {
      const run = await start();
      const plan = await claim();
      await iac.iacExecutorService.uploadPlan(plan.token, iacPlan());
      await iac.iacExecutorService.reportResult(plan.token, { exitCode: 0 });
      if (!options.autoApply) await iac.iacRunService.confirmRun({ actor: admin, projectId, runId: run.id });
      const apply = await claim();
      expect(apply.spec.type).toBe(IacRunJobType.Apply);
      return { run, apply };
    };
    const expireLease = (jobId: string) =>
      h
        .db(TableName.IacRunJob)
        .where({ id: jobId })
        .update({ leaseExpiresAt: new Date(Date.now() - 1000) });
    return { iac, ...project, start, claim, status, workspace, versions, reachApply, expireLease };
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
    const { iac, start, claim, status, scope, workspace } = await setup();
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
    expect((await workspace()).toJSON().lockedByRunId).toBe(first.id);
  });

  test("should start the next run once the holder is discarded", async () => {
    // Setup
    const { iac, admin, projectId, start, claim } = await setup();
    const first = await start();
    const second = await start();
    const plan = await claim();
    await iac.iacExecutorService.uploadPlan(plan.token, iacPlan());
    await iac.iacExecutorService.reportResult(plan.token, { exitCode: 0 });

    // Action
    await iac.iacRunService.discardRun({ actor: admin, projectId, runId: first.id });
    const next = await claim();

    // Assert
    expect(next.spec.runId).toBe(second.id);
  });

  test("should let a speculative plan run while another run holds the lock, without letting it write state", async () => {
    // Setup
    const { iac, start, claim, workspace } = await setup();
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
    expect((await workspace()).toJSON().lockedByRunId).toBe(holder.id);
    expect((await workspace()).currentStateVersionId).toBeNull();
  });

  test("should refuse a state write from a plan job", async () => {
    // Setup
    const { iac, start, claim, versions } = await setup();
    await start();
    const plan = await claim();

    // Action
    const write = settled(iac.iacExecutorService.writeState(plan.token, { state: iacState(1), engineLockId: null }));

    // Assert
    await expect(write).rejects.toBeInstanceOf(RuleViolationError);
    expect(await versions()).toHaveLength(0);
  });

  test("should record one version per distinct state an apply writes and release the lock when it finishes", async () => {
    // Setup
    const { iac, reachApply, status, workspace, versions } = await setup();
    const { run, apply } = await reachApply();

    // Action
    await lockAndWrite(iac, apply.token, 1, ["a"]);
    await lockAndWrite(iac, apply.token, 1, ["a"]);
    await lockAndWrite(iac, apply.token, 2, ["a", "b"]);
    await iac.iacExecutorService.reportResult(apply.token, { exitCode: 0 });

    // Assert
    expect(await status(run.id)).toBe(IacRunStatus.Applied);
    expect((await versions()).map((v) => v.version)).toEqual([2, 1]);
    expect((await workspace()).lock).toBeNull();
  });

  test("should refuse a state write that does not carry the engine lock it took", async () => {
    // Setup
    const { iac, reachApply, versions } = await setup();
    const { apply } = await reachApply();
    await iac.iacExecutorService.lockState(apply.token, { id: "engine-1", info: {} });

    // Action
    const wrongLock = settled(
      iac.iacExecutorService.writeState(apply.token, { state: iacState(1), engineLockId: "other" })
    );
    const noLock = settled(iac.iacExecutorService.writeState(apply.token, { state: iacState(1), engineLockId: null }));

    // Assert
    await expect(wrongLock).rejects.toBeInstanceOf(StateConflictError);
    await expect(noLock).rejects.toBeInstanceOf(StateConflictError);
    expect(await versions()).toHaveLength(0);
  });

  test("should give concurrent state writes distinct, gapless versions", async () => {
    // Setup
    const { iac, reachApply, versions, workspace } = await setup();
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
    expect((await workspace()).currentStateVersionId).toBe(written[0].id);
  });

  test("should end the run and free the lock when the executor stops renewing its lease mid-apply", async () => {
    // Setup
    const { iac, reachApply, expireLease, status, workspace, versions } = await setup();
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
    expect((await workspace()).lock).toBeNull();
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
    const { iac, admin, projectId, start, claim, reachApply, status, workspace, versions } = await setup({
      autoApply: true
    });
    const { run: first, apply: firstApply } = await reachApply();

    // Action
    const { endedRun } = await iac.iacWorkspaceService.forceUnlock({ actor: admin, projectId });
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
    expect((await workspace()).toJSON().lockedByRunId).toBe(second.id);
    expect(await versions()).toHaveLength(0);
  });

  test("should refuse to confirm a plan made against state that has since been rolled back", async () => {
    // Setup
    const { iac, admin, projectId, start, claim, reachApply, status, workspace } = await setup();
    const { apply } = await reachApply();
    await lockAndWrite(iac, apply.token, 1, ["a"]);
    await lockAndWrite(iac, apply.token, 2, ["a", "b"]);
    await iac.iacExecutorService.reportResult(apply.token, { exitCode: 0 });
    const run = await start();
    const plan = await claim();
    await iac.iacExecutorService.uploadPlan(plan.token, iacPlan());
    await iac.iacExecutorService.reportResult(plan.token, { exitCode: 0 });
    const [, firstVersion] = (await iac.iacStateService.listVersions({ actor: admin, projectId, limit: 10, offset: 0 }))
      .versions;

    // Action
    const rollbackWhileHeld = settled(
      iac.iacStateService.rollback({ actor: admin, projectId, stateVersionId: firstVersion.id })
    );

    // Assert: the run holds the lock, so state cannot move under its plan
    await expect(rollbackWhileHeld).rejects.toBeInstanceOf(StateConflictError);
    expect(await status(run.id)).toBe(IacRunStatus.NeedsConfirmation);
    expect((await workspace()).toJSON().lockedByRunId).toBe(run.id);
  });

  test("should keep runs queued while a user holds the lock and refuse another user's unlock", async () => {
    // Setup
    const { iac, admin, projectId, member, scope, start, claim } = await setup();
    const operator = await member(ProjectMembershipRole.IacOperator);
    await iac.iacWorkspaceService.lock({ actor: admin, projectId, reason: "maintenance" });
    const run = await start();

    // Action
    const whileLocked = await iac.iacExecutorService.claimJob(scope);
    const otherUnlock = settled(iac.iacWorkspaceService.unlock({ actor: operator, projectId }));
    await otherUnlock.catch(() => undefined);
    const stillLocked = await iac.iacExecutorService.claimJob(scope);
    await iac.iacWorkspaceService.unlock({ actor: admin, projectId });
    const afterUnlock = await claim();

    // Assert
    expect(whileLocked).toBeNull();
    await expect(otherUnlock).rejects.toBeInstanceOf(StateConflictError);
    expect(stillLocked).toBeNull();
    expect(afterUnlock.spec.runId).toBe(run.id);
  });

  test("should keep the lock on a running job until the executor answers a cancel request", async () => {
    // Setup
    const { iac, admin, projectId, start, claim, status, workspace } = await setup();
    const run = await start();
    const plan = await claim();

    // Action
    await iac.iacRunService.cancelRun({ actor: admin, projectId, runId: run.id });
    const heldAfterRequest = (await workspace()).toJSON().lockedByRunId;
    const { cancelRequested } = await iac.iacExecutorService.heartbeat(plan.token);
    await iac.iacExecutorService.reportResult(plan.token, { exitCode: 1 });

    // Assert
    expect(heldAfterRequest).toBe(run.id);
    expect(cancelRequested).toBe(true);
    expect(await status(run.id)).toBe(IacRunStatus.Canceled);
    expect((await workspace()).lock).toBeNull();
  });

  test("should not let a gateway that is not the project's executor claim its jobs", async () => {
    // Setup
    const { iac, org, start } = await setup();
    await start();
    const [other] = await h.db(TableName.GatewayV2).insert({ orgId: org.id, name: "other" }).returning("*");

    // Action
    const claimed = await iac.iacExecutorService.claimJob({ gatewayId: other.id, gatewayPoolIds: [] });

    // Assert
    expect(claimed).toBeNull();
  });
});
