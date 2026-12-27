import { TActorContext } from "@app/domains/lib/actor-context";
import { EventType, UserAgentType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { recordGithubOrgSyncAudits } from "./github-org-sync-audits";

const actor = {
  principal: { type: ActorType.USER, id: "admin-id" },
  org: { id: "org-id" }
} as unknown as TActorContext;

describe("recordGithubOrgSyncAudits", () => {
  test("records the actor, affected membership, GitHub organization, and sync trigger", async () => {
    const record = vi.fn(async () => undefined);
    const source = {
      actor: {
        type: ActorType.USER,
        metadata: { userId: "admin-id", username: "admin@example.com", email: "admin@example.com" }
      },
      ipAddress: "127.0.0.1",
      userAgent: "vitest",
      userAgentType: UserAgentType.OTHER
    } as const;

    await recordGithubOrgSyncAudits({ record } as never, actor, {
      syncTrigger: "manual",
      source,
      report: {
        githubOrgName: "acme",
        changes: [
          {
            action: "add",
            groupId: "group-a",
            groupName: "platform",
            userId: "user-a",
            username: "user-a@example.com"
          },
          {
            action: "remove",
            groupId: "group-b",
            groupName: "security",
            userId: "user-b",
            username: "user-b@example.com"
          }
        ]
      }
    });

    expect(record).toHaveBeenNthCalledWith(1, actor, {
      ...source,
      event: {
        type: EventType.ADD_USER_TO_GROUP,
        metadata: {
          groupId: "group-a",
          groupName: "platform",
          userId: "user-a",
          username: "user-a@example.com",
          source: "github-org-sync",
          githubOrgName: "acme",
          syncTrigger: "manual"
        }
      }
    });
    expect(record).toHaveBeenNthCalledWith(2, actor, {
      ...source,
      event: {
        type: EventType.REMOVE_USER_FROM_GROUP,
        metadata: {
          groupId: "group-b",
          groupName: "security",
          userId: "user-b",
          username: "user-b@example.com",
          source: "github-org-sync",
          githubOrgName: "acme",
          syncTrigger: "manual"
        }
      }
    });
  });

  test("records nothing for a sync that made no report", async () => {
    const record = vi.fn(async () => undefined);

    await recordGithubOrgSyncAudits({ record } as never, actor, { report: null, syncTrigger: "login" });

    expect(record).not.toHaveBeenCalled();
  });
});
