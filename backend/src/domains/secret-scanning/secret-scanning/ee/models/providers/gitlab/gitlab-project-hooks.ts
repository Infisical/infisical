import { TGitLabDataSourceCredentials } from "./gitlab-secret-scanning-types";

export type TGitLabProjectHooks = Extract<TGitLabDataSourceCredentials, { projectHooks: unknown }>["projectHooks"];

export type TGitLabProjectHookPlan = { kept: TGitLabProjectHooks; stale: TGitLabProjectHooks; missing: string[] };

// Null when every included project already has its hook and no hook is left over.
export const planGitLabProjectHooks = (
  hooks: TGitLabProjectHooks,
  includedProjectNames: string[]
): TGitLabProjectHookPlan | null => {
  const kept = hooks.filter(({ projectName }) => includedProjectNames.includes(projectName));
  const stale = hooks.filter(({ projectName }) => !includedProjectNames.includes(projectName));
  const missing = includedProjectNames.filter((name) => !kept.some(({ projectName }) => projectName === name));

  return stale.length || missing.length ? { kept, stale, missing } : null;
};
