import { toIacVcsEvent } from "./github-webhook-event";

const SHA = "a".repeat(40);
const body = (payload: unknown) => Buffer.from(JSON.stringify(payload));

const push = (overrides: Record<string, unknown> = {}) => ({
  ref: "refs/heads/main",
  after: SHA,
  repository: { full_name: "acme/infra" },
  installation: { id: 4242 },
  head_commit: { message: "add bucket\n\ndetails" },
  commits: [{ added: ["envs/dev/main.tf"], modified: ["README.md"], removed: [] }],
  ...overrides
});

const pullRequest = (headRepo: { full_name: string } | null, action = "opened") => ({
  action,
  number: 7,
  repository: { full_name: "acme/infra" },
  installation: { id: 4242 },
  pull_request: {
    title: "PR 7",
    base: { ref: "main", repo: { full_name: "acme/infra" } },
    head: { ref: "feature", sha: SHA, repo: headRepo }
  }
});

describe("toIacVcsEvent", () => {
  test("should read a branch push with the paths its commits touched", () => {
    expect(toIacVcsEvent("push", body(push()))).toEqual({
      kind: "push",
      installationId: "4242",
      repository: "acme/infra",
      branch: "main",
      commitSha: SHA,
      message: "add bucket\n\ndetails",
      changedPaths: ["envs/dev/main.tf", "README.md"]
    });
  });

  test("should report unknown paths when the push holds as many commits as GitHub lists", () => {
    const commits = Array.from({ length: 20 }, () => ({ modified: ["a.tf"] }));

    const event = toIacVcsEvent("push", body(push({ commits })));

    expect(event).toMatchObject({ kind: "push", changedPaths: null });
  });

  test.each([
    ["a tag", push({ ref: "refs/tags/v1" })],
    ["a deleted branch", push({ deleted: true })],
    ["a commit id that is not a hash", push({ after: "main/../../x" })]
  ])("should ignore a push of %s", (_name, payload) => {
    expect(toIacVcsEvent("push", body(payload))).toBeNull();
  });

  test("should mark a pull request from another repository, or from a deleted one, as a fork", () => {
    const same = toIacVcsEvent("pull_request", body(pullRequest({ full_name: "Acme/Infra" })));
    const fork = toIacVcsEvent("pull_request", body(pullRequest({ full_name: "mallory/infra" })));
    const deleted = toIacVcsEvent("pull_request", body(pullRequest(null)));

    expect(same).toMatchObject({ kind: "pull-request", number: 7, headSha: SHA, isFromFork: false });
    expect(fork).toMatchObject({ isFromFork: true });
    expect(deleted).toMatchObject({ isFromFork: true });
  });

  test("should ignore pull request actions that change no code, other events and unreadable bodies", () => {
    expect(toIacVcsEvent("pull_request", body(pullRequest({ full_name: "acme/infra" }, "closed")))).toBeNull();
    expect(toIacVcsEvent("issues", body(push()))).toBeNull();
    expect(toIacVcsEvent(undefined, body(push()))).toBeNull();
    expect(toIacVcsEvent("push", Buffer.from("{not json"))).toBeNull();
  });

  test("should ignore an event that names no app installation", () => {
    expect(toIacVcsEvent("push", body(push({ installation: undefined })))).toBeNull();
  });
});
