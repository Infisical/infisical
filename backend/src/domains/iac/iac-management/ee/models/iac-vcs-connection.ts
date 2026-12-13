import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

export enum IacVcsProvider {
  GitHub = "github"
}

const WEB_URL: Record<IacVcsProvider, string> = {
  [IacVcsProvider.GitHub]: "https://github.com"
};

// Where a run's source can be opened on the provider's site.
export const vcsSourceLinks = (source: {
  provider: IacVcsProvider | null;
  repository: string | null;
  branch: string;
  commitSha: string;
  pullRequestNumber: number | null;
}) => {
  if (!source.provider || !source.repository) return null;
  const base = `${WEB_URL[source.provider]}/${source.repository}`;
  return {
    commit: source.commitSha ? `${base}/commit/${source.commitSha}` : null,
    branch: source.branch ? `${base}/tree/${source.branch.split("/").map(encodeURIComponent).join("/")}` : null,
    pullRequest: source.pullRequestNumber ? `${base}/pull/${source.pullRequestNumber}` : null
  };
};

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_TRIGGER_PATHS = 50;
const MAX_TRIGGER_PATH_LENGTH = 512;

export type TIacVcsConnectionRecord = {
  id: string;
  projectId: string;
  provider: IacVcsProvider;
  appConnectionId: string;
  repository: string;
  branch: string;
  triggerPaths: string[];
  speculativePlansEnabled: boolean;
  postPlanComments: boolean;
};

type TIacVcsSettings = Pick<
  TIacVcsConnectionRecord,
  "appConnectionId" | "repository" | "branch" | "triggerPaths" | "speculativePlansEnabled" | "postPlanComments"
>;

const validate = (settings: TIacVcsSettings): TIacVcsSettings => {
  const repository = settings.repository.trim();
  if (!REPOSITORY_PATTERN.test(repository)) {
    throw new RuleViolationError({ message: `'${repository}' is not a repository name like owner/name` });
  }
  const branch = settings.branch.trim();
  if (!branch) throw new RuleViolationError({ message: "A branch to track is required" });
  const triggerPaths = [
    ...new Set(
      settings.triggerPaths
        .map((path) =>
          path
            .trim()
            .replace(/^\/+/, "")
            // `modules/**` is how other tools spell "everything under modules", so it is read as that prefix.
            .replace(/\/\*{1,2}$/, "")
        )
        .filter(Boolean)
    )
  ];
  const pattern = triggerPaths.find((path) => /[*?]/.test(path));
  if (pattern) {
    throw new RuleViolationError({
      message: `'${pattern}' is a pattern. A trigger path is a file or a directory, such as modules/network, and matches everything under it.`
    });
  }
  if (triggerPaths.length > MAX_TRIGGER_PATHS) {
    throw new RuleViolationError({ message: `At most ${MAX_TRIGGER_PATHS} trigger paths are allowed` });
  }
  if (triggerPaths.some((path) => path.length > MAX_TRIGGER_PATH_LENGTH)) {
    throw new RuleViolationError({
      message: `A trigger path cannot be longer than ${MAX_TRIGGER_PATH_LENGTH} characters`
    });
  }
  return { ...settings, repository, branch, triggerPaths };
};

// A trigger path is a directory prefix (`modules/network`) or a file. No globs: a prefix covers what teams ask for
// and cannot be written in a way that silently matches nothing.
const isUnder = (file: string, triggerPath: string) => {
  const prefix = triggerPath.replace(/\/+$/, "");
  return file === prefix || file.startsWith(`${prefix}/`);
};

export class IacVcsConnection {
  private constructor(private record: TIacVcsConnectionRecord) {}

  static create(input: TIacVcsSettings & { projectId: string }): IacVcsConnection {
    const { projectId, ...settings } = input;
    return new IacVcsConnection({
      id: randomUUID(),
      projectId,
      provider: IacVcsProvider.GitHub,
      ...validate(settings)
    });
  }

  static restore(record: TIacVcsConnectionRecord): IacVcsConnection {
    return new IacVcsConnection({ ...record });
  }

  get id() {
    return this.record.id;
  }

  get projectId() {
    return this.record.projectId;
  }

  get appConnectionId() {
    return this.record.appConnectionId;
  }

  get provider() {
    return this.record.provider;
  }

  get repository() {
    return this.record.repository;
  }

  get branch() {
    return this.record.branch;
  }

  get postsPlanComments() {
    return this.record.postPlanComments;
  }

  // GitHub compares repository names without case.
  tracks(repository: string): boolean {
    return this.record.repository.toLowerCase() === repository.toLowerCase();
  }

  // `changedPaths` is null when the provider could not list them (a push with too many commits), which runs.
  matchesPush(input: { branch: string; changedPaths: string[] | null }): boolean {
    if (input.branch !== this.record.branch) return false;
    if (this.record.triggerPaths.length === 0 || input.changedPaths === null) return true;
    return input.changedPaths.some((file) => this.record.triggerPaths.some((path) => isUnder(file, path)));
  }

  // A pull request from a fork runs code its author controls with this project's variables, so it never plans.
  matchesPullRequest(input: { baseBranch: string; isFromFork: boolean }): boolean {
    return this.record.speculativePlansEnabled && !input.isFromFork && input.baseBranch === this.record.branch;
  }

  update(settings: TIacVcsSettings): void {
    this.record = { ...this.record, ...validate(settings) };
  }

  toJSON(): TIacVcsConnectionRecord {
    return { ...this.record };
  }
}

// What a provider's webhook says happened, already translated out of the provider's payload.
export type TIacVcsEvent =
  | {
      kind: "push";
      installationId: string;
      repository: string;
      branch: string;
      commitSha: string;
      message: string;
      changedPaths: string[] | null;
    }
  | {
      kind: "pull-request";
      installationId: string;
      repository: string;
      number: number;
      title: string;
      baseBranch: string;
      headBranch: string;
      headSha: string;
      isFromFork: boolean;
    };
