import { EntityNotFoundError } from "@app/domains/lib/errors";

import { IacProjectSettings } from "../../models/iac-project-settings";
import { IacRun } from "../../models/iac-run";
import { iacProjectLock, TIacStores } from "../dependencies";

// Takes the project lock, then reads the settings. Reading first would let another transaction change the lock
// holder between the read and the write.
export const lockProjectSettings = async (stores: TIacStores, projectId: string): Promise<IacProjectSettings> => {
  await stores.locks.acquire(iacProjectLock(projectId));
  const projectSettings = await stores.projectSettingsStore.findByProjectId(projectId);
  if (!projectSettings) throw new EntityNotFoundError({ message: `Project '${projectId}' has no IaC settings` });
  return projectSettings;
};

// For a write made by a person: a project has no settings row until the first one, so that reading the settings never
// writes. Runs and jobs keep using lockProjectSettings, since a project that never saved settings has no executor.
export const lockOrCreateProjectSettings = async (
  stores: TIacStores,
  { projectId, orgId }: { projectId: string; orgId: string }
): Promise<IacProjectSettings> => {
  await stores.locks.acquire(iacProjectLock(projectId));
  const existing = await stores.projectSettingsStore.findByProjectId(projectId);
  if (existing) return existing;
  const projectSettings = IacProjectSettings.create({ projectId, orgId });
  await stores.projectSettingsStore.insert(projectSettings);
  return projectSettings;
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
    projectSettings,
    run,
    now,
    jobOutcome
  }: { projectSettings: IacProjectSettings; run: IacRun; now: Date; jobOutcome: "cancel" | "fail" }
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
  if (projectSettings.releaseRun(run.id)) await stores.projectSettingsStore.save(projectSettings);
};
