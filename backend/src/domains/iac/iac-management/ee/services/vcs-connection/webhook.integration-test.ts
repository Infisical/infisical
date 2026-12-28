import { createHmac, randomInt } from "node:crypto";

import { ProjectMembershipRole, TableName } from "@app/db/schemas";
import { PermissionDeniedError, QuotaExceededError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IacRunKind, IacRunStatus } from "../../models/iac-run";
import { toIacVcsEvent } from "../../router/github-webhook-event";
import { buildIacManagement, createIacProject } from "../../testing/build-iac-management";

const HEAD = "b".repeat(40);
const WEBHOOK_SECRET = "the-app-webhook-secret";

describe("IaC repository events", () => {
  const h = setupIntegration();
  // Stands in for the app connections' credentials: which installation each one holds now.
  const installations = new Map<string, string>();

  const connect = async (iac: Awaited<ReturnType<typeof buildIacManagement>>, installationId: string) => {
    const project = await createIacProject(h.db, h.factories, iac);
    const { projectId, stackId, admin, org } = project;
    const [appConnection] = await h
      .db(TableName.AppConnection)
      .insert({
        name: `github-${projectId}`,
        app: "github-iac",
        method: "github-app",
        orgId: org.id,
        encryptedCredentials: Buffer.from("unused")
      })
      .returning("*");
    await iac.iacVcsConnectionService.saveConnection({
      actor: admin,
      projectId,
      appConnectionId: appConnection.id,
      repository: "acme/infra",
      branch: "main",
      speculativePlansEnabled: true,
      postPlanComments: true
    });
    await iac.iacStackService.updateStack({
      actor: admin,
      projectId,
      stackId,
      source: { triggerPaths: ["envs/dev"] }
    });
    installations.set(appConnection.id, installationId);
    const runs = async () =>
      (await iac.iacRunService.listRuns({ actor: admin, projectId, stackId, limit: 100, offset: 0 })).runs;
    return { ...project, runs };
  };

  const setup = async () => {
    const iac = await buildIacManagement(h.db);
    // The database is shared by the tests in this file, so each one is its own installation of the app.
    const installationId = String(randomInt(1, 2 ** 47));
    const project = await connect(iac, installationId);

    // What GitHub sends: the event name, the raw body, and the body's HMAC under the app's webhook secret.
    const deliverAll = (
      event: string,
      payload: unknown,
      {
        secret = WEBHOOK_SECRET,
        head = HEAD,
        configuredSecret = WEBHOOK_SECRET,
        pullRequestHead,
        pullRequestFiles = ["envs/dev/main.tf"]
      }: Partial<Record<"secret" | "head" | "configuredSecret" | "pullRequestHead", string>> & {
        pullRequestFiles?: string[] | null;
      } = {}
    ) => {
      const rawBody = Buffer.from(
        JSON.stringify({ installation: { id: Number(installationId) }, ...(payload as object) })
      );
      return iac.iacVcsConnectionService.receiveWebhook({
        webhookSecret: configuredSecret,
        signature: `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
        rawBody,
        toEvent: () => toIacVcsEvent(event, rawBody),
        usesInstallation: async (connection, id) => installations.get(connection.appConnectionId) === id,
        getBranchHead: async () => ({ commitSha: head, message: "head of the branch" }),
        // The event's own commit unless a test says the pull request has moved on since.
        getPullRequestHead: async () =>
          pullRequestHead ?? (payload as { pull_request: { head: { sha: string } } }).pull_request.head.sha,
        getPullRequestChangedPaths: async () => pullRequestFiles
      });
    };
    const deliver = async (...args: Parameters<typeof deliverAll>) => (await deliverAll(...args)).started[0] ?? null;
    return { iac, ...project, installationId, deliver, deliverAll };
  };

  const push = (commitSha: string, files = ["envs/dev/main.tf"]) => ({
    ref: "refs/heads/main",
    after: commitSha,
    repository: { full_name: "acme/infra" },
    head_commit: { message: "change the bucket" },
    commits: [{ modified: files }]
  });

  const pullRequest = (number: number, headSha: string) => ({
    action: "synchronize",
    number,
    repository: { full_name: "acme/infra" },
    pull_request: {
      title: `Change ${number}`,
      base: { ref: "main", repo: { full_name: "acme/infra" } },
      head: { ref: `feature-${number}`, sha: headSha, repo: { full_name: "acme/infra" } }
    }
  });
  const sha = (n: number) => n.toString(16).padStart(40, "0");

  test("should refuse every event while the instance has no webhook secret, even one signed with an empty secret", async () => {
    // Setup
    const { deliver, runs } = await setup();

    // Action
    const delivery = deliver("push", push(HEAD), { secret: "", configuredSecret: "" });

    // Assert
    await expect(delivery).rejects.toThrow("Invalid webhook signature");
    expect(await runs()).toHaveLength(0);
  });

  test("should keep starting runs after the app is reinstalled and the connection reauthorized", async () => {
    // Setup: the app connection now holds a new installation.
    const { deliver, runs } = await setup();
    const reinstalled = String(randomInt(1, 2 ** 47));
    installations.set([...installations.keys()].at(-1) as string, reinstalled);

    // Action
    const run = await deliver("push", { ...push(HEAD), installation: { id: Number(reinstalled) } });

    // Assert
    expect(run).not.toBeNull();
    expect(await runs()).toHaveLength(1);
  });

  test("should ignore a push that touches no watched path, another branch, or another repository", async () => {
    // Setup
    const { deliver, runs } = await setup();

    // Action
    const unwatched = await deliver("push", push(HEAD, ["docs/readme.md"]));
    const otherBranch = await deliver("push", { ...push(HEAD), ref: "refs/heads/feature" });
    const otherRepository = await deliver("push", { ...push(HEAD), repository: { full_name: "acme/other" } });

    // Assert
    expect([unwatched, otherBranch, otherRepository]).toEqual([null, null, null]);
    expect(await runs()).toHaveLength(0);
  });

  test("should refuse a viewer who changes the repository connection and keep it as it was", async () => {
    // Setup
    const { iac, projectId, admin, member } = await setup();
    const viewer = await member(ProjectMembershipRole.Viewer);
    const before = await iac.iacVcsConnectionService.findConnection({ actor: admin, projectId });

    // Action
    const removal = iac.iacVcsConnectionService.deleteConnection({ actor: viewer, projectId });

    // Assert
    await expect(removal).rejects.toThrow(PermissionDeniedError);
    const after = await iac.iacVcsConnectionService.findConnection({ actor: admin, projectId });
    expect(after?.toJSON()).toEqual(before?.toJSON());
  });
  test("should cancel a pull request's queued plan when a newer commit is pushed to it, and leave other runs alone", async () => {
    // Setup
    const { deliver, deliverAll, runs } = await setup();
    const older = await deliver("pull_request", pullRequest(7, sha(1)));
    const otherPullRequest = await deliver("pull_request", pullRequest(8, sha(2)));
    const pushRun = await deliver("push", push(HEAD));

    // Action
    const { started, superseded } = await deliverAll("pull_request", pullRequest(7, sha(3)));

    // Assert
    expect(superseded.map((run) => run.id)).toEqual([older?.id]);
    const byId = new Map((await runs()).map((run) => [run.id, run.toJSON()]));
    expect(byId.get(older!.id)).toMatchObject({
      status: IacRunStatus.Canceled,
      errorMessage: "Replaced by a plan of a newer commit to the pull request."
    });
    expect(byId.get(started[0].id)?.status).toBe(IacRunStatus.Pending);
    expect(byId.get(otherPullRequest!.id)?.status).toBe(IacRunStatus.Pending);
    expect(byId.get(pushRun!.id)?.status).toBe(IacRunStatus.Pending);
  });

  test("should ask a pull request's running plan to stop when a newer commit is pushed to it", async () => {
    // Setup
    const { iac, deliver, deliverAll, scope } = await setup();
    const older = await deliver("pull_request", pullRequest(7, sha(1)));
    const claimed = await iac.iacExecutorService.claimJob(scope);
    expect(claimed?.spec.runId).toBe(older?.id);

    // Action
    const { superseded } = await deliverAll("pull_request", pullRequest(7, sha(2)));

    // Assert: it stays unfinished until its gateway reports, and is told to stop at its next heartbeat.
    expect(superseded).toHaveLength(0);
    expect(await iac.iacExecutorService.heartbeat(claimed!.token)).toEqual({ cancelRequested: true });
  });

  test("should drop a late event for a commit that is no longer the pull request's head, and keep the head's plan", async () => {
    // Setup
    const { deliverAll, runs } = await setup();
    const { started: headPlans } = await deliverAll("pull_request", pullRequest(7, sha(2)));

    // Action
    const late = await deliverAll("pull_request", pullRequest(7, sha(1)), { pullRequestHead: sha(2) });

    // Assert
    expect(late).toEqual({ started: [], superseded: [], skipped: [] });
    expect((await runs()).map((run) => [run.id, run.toJSON().status])).toEqual([
      [headPlans[0].id, IacRunStatus.Pending]
    ]);
  });

  test("should queue a newer commit's plan at the pull request limit while the plan it replaces is stopping", async () => {
    // Setup
    const { iac, deliver, deliverAll, scope } = await setup();
    const older = await deliver("pull_request", pullRequest(1, sha(1)));
    expect((await iac.iacExecutorService.claimJob(scope))?.spec.runId).toBe(older?.id);
    for (let number = 2; number <= 25; number += 1) {
      // eslint-disable-next-line no-await-in-loop -- each delivery counts the runs the previous ones queued
      await deliver("pull_request", pullRequest(number, sha(number)));
    }

    // Action
    const { started } = await deliverAll("pull_request", pullRequest(1, sha(100)));

    // Assert
    expect(started).toHaveLength(1);
  });

  test("should start a push's run only on the stacks that track its branch and watch a path it changed", async () => {
    // Setup
    const { iac, admin, projectId, stackId, deliverAll } = await setup();
    const stackOf = async (name: string, source: { branch?: string; triggerPaths?: string[] }) =>
      (await iac.iacStackService.createStack({ actor: admin, projectId, name, source })).id;
    const prod = await stackOf("prod", { triggerPaths: ["envs/prod", "modules"] });
    const everything = await stackOf("everything", {});
    await stackOf("release", { branch: "release", triggerPaths: ["envs/prod"] });
    await stackOf("staging", { triggerPaths: ["envs/staging"] });

    // Action
    const { started } = await deliverAll("push", push(HEAD, ["envs/prod/main.tf"]));
    const shared = await deliverAll("push", push(sha(9), ["modules/network/vpc.tf", "envs/dev/main.tf"]), {
      head: sha(9)
    });

    // Assert
    expect(started.map((run) => run.stackId).sort()).toEqual([prod, everything].sort());
    expect(shared.started.map((run) => run.stackId).sort()).toEqual([stackId, prod, everything].sort());
  });

  test("should plan a pull request only on the stacks that watch a path it changes", async () => {
    // Setup
    const { iac, admin, projectId, stackId, deliverAll } = await setup();
    const prod = await iac.iacStackService.createStack({
      actor: admin,
      projectId,
      name: "prod",
      source: { triggerPaths: ["envs/prod"] }
    });

    // Action
    const ofProd = await deliverAll("pull_request", pullRequest(1, sha(1)), {
      pullRequestFiles: ["envs/prod/main.tf"]
    });
    const ofNeither = await deliverAll("pull_request", pullRequest(2, sha(2)), { pullRequestFiles: ["README.md"] });
    // GitHub could not list every file, so every stack plans rather than one being missed.
    const unknown = await deliverAll("pull_request", pullRequest(3, sha(3)), { pullRequestFiles: null });

    // Assert
    expect(ofProd.started.map((run) => run.stackId)).toEqual([prod.id]);
    expect(ofNeither.started).toHaveLength(0);
    // The stacks that planned nothing are named, so the repository is told their checks passed.
    expect(ofProd.skipped.map(({ connection, ...plan }) => ({ ...plan, ...connection.toJSON() }))).toEqual([
      expect.objectContaining({ projectId, stackId, commitSha: sha(1), repository: "acme/infra" })
    ]);
    expect(ofNeither.skipped.map((plan) => plan.stackId).sort()).toEqual([stackId, prod.id].sort());
    expect(unknown.skipped).toHaveLength(0);
    expect(unknown.started.map((run) => run.stackId).sort()).toEqual([stackId, prod.id].sort());
  });

  test("should not report a skipped plan for a push, an outdated commit or a stack on another branch", async () => {
    // Setup
    const { iac, admin, projectId, deliverAll } = await setup();
    await iac.iacStackService.createStack({
      actor: admin,
      projectId,
      name: "release",
      source: { branch: "release", triggerPaths: ["envs/prod"] }
    });

    // Action
    const pushed = await deliverAll("push", push(HEAD, ["README.md"]));
    const outdated = await deliverAll("pull_request", pullRequest(1, sha(1)), {
      pullRequestFiles: ["README.md"],
      pullRequestHead: sha(2)
    });
    const current = await deliverAll("pull_request", pullRequest(1, sha(2)), { pullRequestFiles: ["README.md"] });

    // Assert
    expect(pushed).toEqual({ started: [], superseded: [], skipped: [] });
    expect(outdated).toEqual({ started: [], superseded: [], skipped: [] });
    // The pull request targets main, which the release stack does not plan.
    expect(current.skipped).toHaveLength(1);
  });

  test("should replace a pull request's older plan on its own stack and leave the other stack's plan", async () => {
    // Setup
    const { iac, admin, projectId, stackId, deliverAll } = await setup();
    const prod = await iac.iacStackService.createStack({
      actor: admin,
      projectId,
      name: "prod",
      source: { triggerPaths: ["envs/prod"] }
    });
    const first = await deliverAll("pull_request", pullRequest(7, sha(1)), {
      pullRequestFiles: ["envs/prod/main.tf", "envs/dev/main.tf"]
    });
    expect(first.started).toHaveLength(2);

    // Action: the newer commit no longer touches the default stack's path.
    const second = await deliverAll("pull_request", pullRequest(7, sha(2)), {
      pullRequestFiles: ["envs/prod/main.tf"]
    });

    // Assert
    expect(second.started.map((run) => run.stackId)).toEqual([prod.id]);
    expect(second.superseded.map((run) => run.stackId)).toEqual([prod.id]);
    const ofDefault = await iac.iacRunService.listRuns({ actor: admin, projectId, stackId, limit: 10, offset: 0 });
    expect(ofDefault.runs.map((run) => run.toJSON().status)).toEqual([IacRunStatus.Pending]);
  });

  test("should count pull request plans apart, so open pull requests never fill the queue other runs need", async () => {
    // Setup
    const { iac, projectId, stackId, admin, deliver, runs } = await setup();
    for (let number = 1; number <= 25; number += 1) {
      // eslint-disable-next-line no-await-in-loop -- each delivery counts the runs the previous ones queued
      await deliver("pull_request", pullRequest(number, sha(number)));
    }

    // Action
    const refused = deliver("pull_request", pullRequest(26, sha(26)));
    await expect(refused).rejects.toBeInstanceOf(QuotaExceededError);
    for (let i = 0; i < 50; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- as above
      await iac.iacRunService.startRun({
        actor: admin,
        projectId,
        stackId,
        kind: IacRunKind.PlanAndApply,
        message: "run",
        branch: "main",
        commitSha: HEAD
      });
    }

    // Assert
    await expect(refused).rejects.toThrow(
      "The stack already has 25 unfinished pull request plans. Cancel some or wait for them to finish."
    );
    expect(await runs()).toHaveLength(75);
  });
});
