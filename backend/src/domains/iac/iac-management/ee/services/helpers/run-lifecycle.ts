import { EntityNotFoundError } from "@app/domains/lib/errors";

import { IacRun } from "../../models/iac-run";
import { IacWorkspace } from "../../models/iac-workspace";
import { iacProjectLock, TIacStores } from "../dependencies";

// Takes the project lock, then reads the workspace. Reading first would let another transaction change the lock
// holder between the read and the write.
export const lockWorkspace = async (stores: TIacStores, projectId: string): Promise<IacWorkspace> => {
  await stores.locks.acquire(iacProjectLock(projectId));
  const workspace = await stores.workspaceStore.findByProjectId(projectId);
  if (!workspace) throw new EntityNotFoundError({ message: `Project '${projectId}' has no IaC workspace` });
  return workspace;
};

export const findRunOrThrow = async (stores: TIacStores, projectId: string, runId: string): Promise<IacRun> => {
  const run = await stores.runStore.findById(projectId, runId);
  if (!run) throw new EntityNotFoundError({ message: `Run '${runId}' not found` });
  return run;
};

// Every way a run ends goes through here, so the project lock is given back exactly when the run stops being able
// to write state: its unfinished jobs are ended first, which is what makes their tokens stop working.
export const endRun = async (
  stores: TIacStores,
  {
    workspace,
    run,
    now,
    jobOutcome
  }: { workspace: IacWorkspace; run: IacRun; now: Date; jobOutcome: "cancel" | "fail" }
): Promise<void> => {
  const jobs = await stores.runJobStore.listByRunId(run.id);
  for (const job of jobs) {
    if (job.isQueued || job.isRunning) {
      if (jobOutcome === "cancel") job.cancel(now);
      else job.fail(run.toJSON().errorMessage ?? "The run ended", now);
      // eslint-disable-next-line no-await-in-loop -- a run has at most two jobs
      await stores.runJobStore.save(job);
    }
  }
  await stores.runStore.save(run);
  if (workspace.releaseRun(run.id)) await stores.workspaceStore.save(workspace);
};
