import { randomUUID } from "node:crypto";

import { ProjectType } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import type { TStreamEventPayload } from "@app/domains/platform/audit-log-streams/ce/module";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";

import { PamSessionActivityEvent, TPamSessionActivitySession } from "../../models/pam-session-activity-event";
import { FakePamProductRoles } from "../../testing/fake-pam-product-roles";
import { pamTestActor } from "../../testing/pam-test-actor";
import { PamStreamActivityPolicyService } from "./service";

const REFUSAL =
  "Only PAM product admins can send PAM session activity to a log stream or change a stream that sends it. Ask a PAM admin to make this change.";

const setup = ({ withPamProject = true }: { withPamProject?: boolean } = {}) => {
  const actor = pamTestActor();
  const projectsService = new FakeProjectsService();
  const pamProjectId = randomUUID();
  if (withPamProject) {
    projectsService.rows.set(pamProjectId, {
      id: pamProjectId,
      name: "pam",
      slug: "pam",
      orgId: actor.org.id,
      type: ProjectType.PAM
    });
  }
  const productRoles = new FakePamProductRoles();
  const policy = new PamStreamActivityPolicyService(projectsService, productRoles.asProjectPermissionService());
  return { actor, pamProjectId, productRoles, policy };
};

const session: TPamSessionActivitySession = {
  id: randomUUID(),
  projectId: "pam-project",
  accountId: null,
  accountName: "prod-db",
  accountType: "postgres",
  folderName: null,
  selectedHost: null,
  userId: randomUUID(),
  identityId: null,
  actorName: "Jane Doe",
  actorEmail: "jane@example.com",
  actorIp: "10.0.0.7",
  actorUserAgent: "infisical-cli"
};

const activity = (events: unknown[]) =>
  PamSessionActivityEvent.fromRecording({ session, orgId: "org-1", chunkIndex: 0, events }).map(
    (event) => event.toJSON() as unknown as TStreamEventPayload
  );

describe("PamStreamActivityPolicyService.assertCanConfigure", () => {
  test("should let the PAM product admin route session activity", async () => {
    // Setup
    const { actor, pamProjectId, productRoles, policy } = setup();
    productRoles.assign(actor.principal.id, pamProjectId, "admin");

    // Action
    const result = policy.assertCanConfigure(actor);

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should refuse a PAM member and an actor outside the PAM project", async () => {
    // Setup
    const member = setup();
    member.productRoles.assign(member.actor.principal.id, member.pamProjectId, "member");
    const outsider = setup();

    // Action
    const results = [
      member.policy.assertCanConfigure(member.actor),
      outsider.policy.assertCanConfigure(outsider.actor)
    ];

    // Assert
    await expect(results[0]).rejects.toThrow(new PermissionDeniedError({ message: REFUSAL }));
    await expect(results[1]).rejects.toThrow(new PermissionDeniedError({ message: REFUSAL }));
  });

  test("should refuse when the org has no PAM project, without a permission lookup", async () => {
    // Setup
    const { actor, productRoles, policy } = setup({ withPamProject: false });

    // Action
    const result = policy.assertCanConfigure(actor);

    // Assert
    await expect(result).rejects.toThrow(REFUSAL);
    expect(productRoles.lookups).toEqual([]);
  });

  test("should rethrow a permission lookup failure that is not a refusal", async () => {
    // Setup
    const { actor, productRoles, policy } = setup();
    productRoles.failure = new Error("database unavailable");

    // Action
    const result = policy.assertCanConfigure(actor);

    // Assert
    await expect(result).rejects.toThrow("database unavailable");
  });
});

describe("PamStreamActivityPolicyService.isActivityEvent", () => {
  test("should tell session activity from audit logs", () => {
    // Setup
    const { policy } = setup();
    const [query] = activity([{ timestamp: "2026-11-19T10:00:00.000Z", input: "SELECT 1", output: "" }]);

    // Action
    const results = [
      policy.isActivityEvent(query),
      policy.isActivityEvent({ id: randomUUID(), createdAt: new Date(), eventType: "pam-session-start" })
    ];

    // Assert
    expect(results).toEqual([true, false]);
  });
});

describe("PamStreamActivityPolicyService.prepareForDelivery", () => {
  const [query, response] = activity([
    { timestamp: "2026-11-19T10:00:00.000Z", input: "SELECT secret FROM vault", output: "hunter2" },
    { timestamp: "2026-11-19T10:00:00.000Z", eventType: "response", requestId: "r1", status: "201" }
  ]);

  test("should withhold activity from a stream with session activity turned off", () => {
    // Setup
    const { policy } = setup();

    // Action
    const prepared = policy.prepareForDelivery(query, null);

    // Assert
    expect(prepared).toBeNull();
  });

  test("should send the event as stored to a stream that includes output", () => {
    // Setup
    const { policy } = setup();

    // Action
    const prepared = policy.prepareForDelivery(query, { includeOutput: true });

    // Assert
    expect(prepared).toBe(query);
  });

  test("should drop results and output-only events for a stream without output", () => {
    // Setup
    const { policy } = setup();

    // Action
    const prepared = [
      policy.prepareForDelivery(query, { includeOutput: false }),
      policy.prepareForDelivery(response, { includeOutput: false })
    ];

    // Assert
    expect(prepared[0]?.eventMetadata).not.toHaveProperty("output");
    expect(prepared[1]).toBeNull();
  });
});
