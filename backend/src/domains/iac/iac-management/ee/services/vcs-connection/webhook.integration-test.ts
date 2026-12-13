import { createHmac, randomInt } from "node:crypto";

import { ProjectMembershipRole, TableName } from "@app/db/schemas";
import { AuthenticationRefusedError, PermissionDeniedError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IAC_REDACTED_VALUE } from "../../models/iac-plan-document";
import { IacRunKind, IacRunTrigger } from "../../models/iac-run";
import { toIacVcsEvent } from "../../router/github-webhook-event";
import { buildIacManagement, createIacProject } from "../../testing/build-iac-management";

const HEAD = "b".repeat(40);
const OLDER = "c".repeat(40);
const WEBHOOK_SECRET = "the-app-webhook-secret";

describe("IaC repository events", () => {
  const h = setupIntegration();
  // Stands in for the app connections' credentials: which installation each one holds now.
  const installations = new Map<string, string>();

  const connect = async (iac: Awaited<ReturnType<typeof buildIacManagement>>, installationId: string) => {
    const project = await createIacProject(h.db, h.factories, iac);
    const { projectId, admin, org } = project;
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
      triggerPaths: ["envs/dev"],
      speculativePlansEnabled: true,
      postPlanComments: true
    });
    installations.set(appConnection.id, installationId);
    const runs = async () =>
      (await iac.iacRunService.listRuns({ actor: admin, projectId, limit: 100, offset: 0 })).runs;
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
        configuredSecret = WEBHOOK_SECRET
      }: Partial<Record<"secret" | "head" | "configuredSecret", string>> = {}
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
        getBranchHead: async () => ({ commitSha: head, message: "head of the branch" })
      });
    };
    const deliver = async (...args: Parameters<typeof deliverAll>) => (await deliverAll(...args))[0] ?? null;
    return { iac, ...project, installationId, deliver, deliverAll };
  };

  const push = (commitSha: string, files = ["envs/dev/main.tf"]) => ({
    ref: "refs/heads/main",
    after: commitSha,
    repository: { full_name: "acme/infra" },
    head_commit: { message: "change the bucket" },
    commits: [{ modified: files }]
  });

  const pullRequest = (headRepository: string) => ({
    action: "opened",
    number: 7,
    repository: { full_name: "acme/infra" },
    pull_request: {
      title: "PR 7",
      base: { ref: "main", repo: { full_name: "acme/infra" } },
      head: { ref: "feature", sha: HEAD, repo: { full_name: headRepository } }
    }
  });

  test("should start a plan-and-apply run for a push to the tracked branch that touches a watched path", async () => {
    // Setup
    const { deliver, runs } = await setup();

    // Action
    const run = await deliver("push", push(HEAD));

    // Assert
    expect(run?.toJSON()).toMatchObject({
      kind: IacRunKind.PlanAndApply,
      trigger: IacRunTrigger.VcsPush,
      branch: "main",
      commitSha: HEAD,
      message: "change the bucket"
    });
    expect((await runs()).map((listed) => listed.id)).toEqual([run?.id]);
  });

  test("should refuse an event signed with another secret and start nothing", async () => {
    // Setup
    const { deliver, runs } = await setup();

    // Action
    const delivery = deliver("push", push(HEAD), { secret: "not-the-webhook-secret" });

    // Assert
    await expect(delivery).rejects.toThrow(AuthenticationRefusedError);
    expect(await runs()).toHaveLength(0);
  });

  test("should refuse every event while the instance has no webhook secret, even one signed with an empty secret", async () => {
    // Setup
    const { deliver, runs } = await setup();

    // Action
    const delivery = deliver("push", push(HEAD), { secret: "", configuredSecret: "" });

    // Assert
    await expect(delivery).rejects.toThrow("Invalid webhook signature");
    expect(await runs()).toHaveLength(0);
  });

  test("should start nothing for an event from another installation of the app", async () => {
    // Setup
    const { deliver, runs } = await setup();

    // Action
    const run = await deliver("push", { ...push(HEAD), installation: { id: 1 } });

    // Assert
    expect(run).toBeNull();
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

  test("should start a run in every project that tracks the repository through the installation", async () => {
    // Setup
    const { iac, projectId, installationId, deliverAll, runs } = await setup();
    const other = await connect(iac, installationId);

    // Action: GitHub writes the repository name in another case.
    const started = await deliverAll("push", { ...push(HEAD), repository: { full_name: "Acme/Infra" } });

    // Assert
    expect(started.map((run) => run.toJSON().projectId).sort()).toEqual([projectId, other.projectId].sort());
    expect(await runs()).toHaveLength(1);
    expect(await other.runs()).toHaveLength(1);
  });

  test("should not run a pushed commit that is no longer the head of its branch", async () => {
    // Setup
    const { deliver, runs } = await setup();
    await deliver("push", push(HEAD));

    // Action: the delivery for the commit before it arrives late.
    const late = await deliver("push", push(OLDER));

    // Assert
    expect(late).toBeNull();
    expect((await runs()).map((run) => run.toJSON().commitSha)).toEqual([HEAD]);
  });

  test("should run the head of the branch for a watched push that a later push has already replaced", async () => {
    // Setup: the later push touched no watched path, so nothing was started for it.
    const { deliver, runs } = await setup();
    await deliver("push", push(HEAD, ["README.md"]));

    // Action
    const late = await deliver("push", push(OLDER));

    // Assert
    expect(late?.toJSON().commitSha).toBe(HEAD);
    expect((await runs()).map((run) => run.toJSON().commitSha)).toEqual([HEAD]);
  });

  test("should start one run when the same push is delivered twice", async () => {
    // Setup
    const { deliver, runs } = await setup();

    // Action
    const first = await deliver("push", push(HEAD));
    const second = await deliver("push", push(HEAD));

    // Assert
    expect(first).not.toBeNull();
    expect(second).toBeNull();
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

  test("should plan a pull request from the repository itself without taking the project lock", async () => {
    // Setup
    const { iac, admin, projectId, deliver } = await setup();

    // Action
    const run = await deliver("pull_request", pullRequest("acme/infra"));

    // Assert
    expect(run?.toJSON()).toMatchObject({
      kind: IacRunKind.Speculative,
      trigger: IacRunTrigger.PullRequest,
      branch: "feature",
      commitSha: HEAD,
      pullRequestNumber: 7
    });
    const projectSettings = await iac.iacProjectSettingsService.getProjectSettings({ actor: admin, projectId });
    expect(projectSettings.toJSON().lockedByRunId).toBeNull();
  });

  test("should not plan a pull request from a fork", async () => {
    // Setup
    const { deliver, runs } = await setup();

    // Action
    const run = await deliver("pull_request", pullRequest("mallory/infra"));

    // Assert
    expect(run).toBeNull();
    expect(await runs()).toHaveLength(0);
  });

  test("should show a viewer the planned changes with sensitive values replaced", async () => {
    // Setup
    const { iac, projectId, scope, member, deliver } = await setup();
    const viewer = await member(ProjectMembershipRole.Viewer);
    const run = await deliver("pull_request", pullRequest("acme/infra"));
    const job = await iac.iacExecutorService.claimJob(scope);
    await iac.iacExecutorService.uploadPlan(job!.token, {
      planFile: Buffer.from("plan-file-bytes"),
      planJson: Buffer.from(
        JSON.stringify({
          variables: { db_password: { value: "hunter2-from-variables" } },
          resource_changes: [
            {
              address: "aws_db_instance.main",
              type: "aws_db_instance",
              change: {
                actions: ["create"],
                before: null,
                after: { name: "main", password: "hunter2" },
                after_sensitive: { password: true }
              }
            }
          ]
        })
      )
    });

    // Action
    const changes = await iac.iacRunService.getPlanChanges({ actor: viewer, projectId, runId: run!.id });

    // Assert
    expect(changes?.resourceChanges[0].change.after).toEqual({ name: "main", password: IAC_REDACTED_VALUE });
    expect(JSON.stringify(changes)).not.toContain("hunter2");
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
});
