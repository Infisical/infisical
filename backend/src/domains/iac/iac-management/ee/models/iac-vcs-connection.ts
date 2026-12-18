import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

export enum IacVcsProvider {
  GitHub = "github"
}

const WEB_URL: Record<IacVcsProvider, string> = {
  [IacVcsProvider.GitHub]: "https://github.com"
};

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

export type TIacVcsConnectionRecord = {
  id: string;
  projectId: string;
  provider: IacVcsProvider;
  appConnectionId: string;
  repository: string;
  branch: string;
  speculativePlansEnabled: boolean;
  postPlanComments: boolean;
};

type TIacVcsSettings = Pick<
  TIacVcsConnectionRecord,
  "appConnectionId" | "repository" | "branch" | "speculativePlansEnabled" | "postPlanComments"
>;

const validate = (settings: TIacVcsSettings): TIacVcsSettings => {
  const repository = settings.repository.trim();
  if (!REPOSITORY_PATTERN.test(repository)) {
    throw new RuleViolationError({ message: `'${repository}' is not a repository name like owner/name` });
  }
  const branch = settings.branch.trim();
  if (!branch) throw new RuleViolationError({ message: "A branch to track is required" });
  return { ...settings, repository, branch };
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

  // A pull request from a fork runs code its author controls with this project's variables, so it never plans.
  plansPullRequest(input: { isFromFork: boolean }): boolean {
    return this.record.speculativePlansEnabled && !input.isFromFork;
  }

  update(settings: TIacVcsSettings): void {
    this.record = { ...this.record, ...validate(settings) };
  }

  toJSON(): TIacVcsConnectionRecord {
    return { ...this.record };
  }
}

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
