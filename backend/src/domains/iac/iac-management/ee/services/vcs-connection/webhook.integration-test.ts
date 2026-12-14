import { createHmac, randomInt } from "node:crypto";

import { ProjectMembershipRole, TableName } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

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
});
