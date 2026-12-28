import { z } from "zod";

import { TIacVcsEvent } from "../models/iac-vcs-connection";

const Repository = z.object({ full_name: z.string() });
const Installation = z.object({ id: z.union([z.number().int(), z.string().min(1)]) });
const CommitSha = z.string().regex(/^[0-9a-f]{40,64}$/);

const PushPayload = z.object({
  ref: z.string(),
  after: CommitSha,
  deleted: z.boolean().optional(),
  repository: Repository,
  installation: Installation,
  head_commit: z.object({ message: z.string() }).nullable().optional(),
  commits: z
    .object({
      added: z.string().array().optional(),
      modified: z.string().array().optional(),
      removed: z.string().array().optional()
    })
    .array()
    .optional()
});

const PullRequestPayload = z.object({
  action: z.string(),
  number: z.number().int(),
  repository: Repository,
  installation: Installation,
  pull_request: z.object({
    title: z.string(),
    base: z.object({ ref: z.string(), repo: Repository }),
    head: z.object({ ref: z.string(), sha: CommitSha, repo: Repository.nullable() })
  })
});

const BRANCH_PREFIX = "refs/heads/";
// GitHub lists at most this many commits in a push. Past it the changed paths are incomplete.
const GITHUB_PUSH_COMMIT_LIMIT = 20;
const PLANNED_PULL_REQUEST_ACTIONS = ["opened", "synchronize", "reopened"];

// Null for an event that starts nothing: another event type, a tag, a deleted branch, a closed pull request, or an
// event that names no app installation.
export const toIacVcsEvent = (eventName: string | undefined, rawBody: Buffer): TIacVcsEvent | null => {
  if (eventName !== "push" && eventName !== "pull_request") return null;
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return null;
  }

  if (eventName === "push") {
    const parsed = PushPayload.safeParse(body);
    if (!parsed.success) return null;
    const { ref, after, deleted, repository, installation, head_commit: headCommit, commits } = parsed.data;
    if (deleted || !ref.startsWith(BRANCH_PREFIX)) return null;
    const isComplete = commits !== undefined && commits.length < GITHUB_PUSH_COMMIT_LIMIT;
    return {
      kind: "push",
      installationId: String(installation.id),
      repository: repository.full_name,
      branch: ref.slice(BRANCH_PREFIX.length),
      commitSha: after,
      message: headCommit?.message ?? "",
      // Null means "unknown", which always matches the watched paths: a run too many beats a run missed.
      changedPaths: isComplete
        ? commits.flatMap((commit) => [...(commit.added ?? []), ...(commit.modified ?? []), ...(commit.removed ?? [])])
        : null
    };
  }

  const parsed = PullRequestPayload.safeParse(body);
  if (!parsed.success || !PLANNED_PULL_REQUEST_ACTIONS.includes(parsed.data.action)) return null;
  const { number, repository, installation, pull_request: pullRequest } = parsed.data;
  return {
    kind: "pull-request",
    installationId: String(installation.id),
    repository: repository.full_name,
    number,
    title: pullRequest.title,
    baseBranch: pullRequest.base.ref,
    headBranch: pullRequest.head.ref,
    headSha: pullRequest.head.sha,
    // A deleted head repository is treated as a fork: its code cannot be vouched for.
    isFromFork: pullRequest.head.repo?.full_name.toLowerCase() !== pullRequest.base.repo.full_name.toLowerCase()
  };
};
