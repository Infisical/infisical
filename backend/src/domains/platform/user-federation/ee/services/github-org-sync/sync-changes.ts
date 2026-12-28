import type { TGithubOrgSyncReport } from "./service";

const carriedChanges = new WeakMap<object, TGithubOrgSyncReport>();

// The membership changes that committed before a sync failed, carried on the error for the router to audit before it
// answers with the error, which is otherwise unchanged.
export const withGithubOrgSyncChanges = <T>(error: T, report: TGithubOrgSyncReport): T => {
  if (!report.changes.length || !error || typeof error !== "object") return error;
  carriedChanges.set(error, report);
  return error;
};

export const githubOrgSyncChangesOf = (error: unknown): TGithubOrgSyncReport | null =>
  error && typeof error === "object" ? (carriedChanges.get(error) ?? null) : null;
