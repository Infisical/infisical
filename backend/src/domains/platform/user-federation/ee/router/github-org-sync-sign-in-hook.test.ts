import { FastifyRequest } from "fastify";

import { EventType, UserAgentType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { TGithubOrgSyncReport } from "../services/github-org-sync/service";
import { withGithubOrgSyncChanges } from "../services/github-org-sync/sync-changes";
import { githubOrgSyncSignInHook } from "./github-org-sync-sign-in-hook";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const principal = { type: ActorType.USER, id: "user-1", authMethod: null };
const source = {
  actor: { type: ActorType.USER, metadata: { userId: "user-1", username: "user-1@example.com", email: null } },
  ipAddress: "127.0.0.1",
  userAgent: "vitest",
  userAgentType: UserAgentType.OTHER
};
const req = { actor: { principal }, auditLogInfo: source } as unknown as FastifyRequest;
const input = { orgId: "org-1", userId: "user-1", username: "user-1@example.com", accessToken: "token" };
const orgActor = { principal, org: { id: "org-1" } };

const report: TGithubOrgSyncReport = {
  githubOrgName: "acme",
  changes: [{ action: "add", groupId: "g-1", groupName: "team", userId: "user-1", username: "user-1@example.com" }]
};

const createHook = (syncUserGroups: () => Promise<TGithubOrgSyncReport | null>) => {
  const record = vi.fn(async () => undefined);
  const forPrincipal = vi.fn(async () => orgActor);
  const hook = githubOrgSyncSignInHook({
    githubOrgSyncService: { syncUserGroups } as never,
    auditLogRecorderService: { record } as never,
    actorContextService: { forPrincipal } as never
  });
  return { hook, record, forPrincipal };
};

const loginAudit = {
  ...source,
  event: {
    type: EventType.ADD_USER_TO_GROUP,
    metadata: {
      groupId: "g-1",
      groupName: "team",
      userId: "user-1",
      username: "user-1@example.com",
      source: "github-org-sync",
      githubOrgName: "acme",
      syncTrigger: "login"
    }
  }
};

describe("githubOrgSyncSignInHook", () => {
  test("audits the changes against the picked org with the request's actor and address", async () => {
    const { hook, record, forPrincipal } = createHook(async () => report);

    await hook.syncUserGroups(req, input);

    expect(forPrincipal).toHaveBeenCalledWith({ principal, orgId: "org-1" });
    expect(record.mock.calls).toEqual([[orgActor, loginAudit]]);
  });

  test("audits the changes a failed sync committed before rethrowing its error", async () => {
    const failure = withGithubOrgSyncChanges(new Error("removal failed"), report);
    const { hook, record } = createHook(async () => {
      throw failure;
    });

    await expect(hook.syncUserGroups(req, input)).rejects.toBe(failure);
    expect(record.mock.calls).toEqual([[orgActor, loginAudit]]);
  });

  test("does not fail the sign-in when the audit context cannot be built", async () => {
    const { hook, record, forPrincipal } = createHook(async () => report);
    forPrincipal.mockRejectedValue(new Error("org gone"));

    await expect(hook.syncUserGroups(req, input)).resolves.toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });
});
