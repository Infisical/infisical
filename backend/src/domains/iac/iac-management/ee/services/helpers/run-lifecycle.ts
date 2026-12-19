import { EntityNotFoundError } from "@app/domains/lib/errors";

import { IacProjectSettings } from "../../models/iac-project-settings";
import { IacRun } from "../../models/iac-run";
import { IacStack } from "../../models/iac-stack";
import { iacProjectLock, iacStackLock, TIacStackRef, TIacStores } from "../dependencies";
import { issuedSecretsCutoff } from "./sensitive-values";

// Takes the stack's lock, then reads the stack. Reading first would let another transaction change the lock holder
// between the read and the write.
export const lockStackIfExists = async (stores: TIacStores, ref: TIacStackRef): Promise<IacStack | null> => {
  await stores.locks.acquire(iacStackLock(ref.stackId));
  return stores.stackStore.findById(ref);
};

export const lockStack = async (stores: TIacStores, ref: TIacStackRef): Promise<IacStack> => {
  const stack = await lockStackIfExists(stores, ref);
  if (!stack) throw new EntityNotFoundError({ message: `Stack '${ref.stackId}' not found` });
  return stack;
};

// A project has no settings row until its first write, so that reading the settings never writes.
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

export const findRunOrThrow = async (stores: TIacStores, ref: TIacStackRef, runId: string): Promise<IacRun> => {
  const run = await stores.runStore.findById(ref, runId);
  if (!run) throw new EntityNotFoundError({ message: `Run '${runId}' not found` });
  return run;
};

// Every way a run ends goes through here, so the stack's lock is given back exactly when the run stops being able
// to write state: its unfinished jobs are ended first, which is what makes their tokens stop working.
export const endRun = async (
  stores: TIacStores,
  { stack, run, now, jobOutcome }: { stack: IacStack; run: IacRun; now: Date; jobOutcome: "cancel" | "fail" }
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
  await stores.runJobStore.clearIssuedSecretsBefore(stack.id, issuedSecretsCutoff(now));
  await stores.runStore.save(run);
  if (stack.releaseRun(run.id)) await stores.stackStore.save(stack);
};
