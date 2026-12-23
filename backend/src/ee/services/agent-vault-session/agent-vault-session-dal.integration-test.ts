import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import {
  AgentVaultSessionServiceScope,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "../agent-vault/agent-vault-enums";
import { agentVaultSessionDALFactory } from "./agent-vault-session-dal";

describe("agentVaultSessionDAL.updateLabel", () => {
  const h = setupIntegration();

  const insertSession = async (projectId: string, userId: string, fields: Record<string, unknown>) => {
    const [row] = await h
      .db(TableName.AgentVaultSession)
      .insert({ projectId, userId, actorName: "Integration", label: "before", ...fields })
      .returning("*");
    return row;
  };

  test("should not relabel an app session whose sign-in has ended", async () => {
    // Setup
    const tn = await h.newTenant();
    const session = await insertSession(tn.project.id, tn.admin.id, {
      source: AgentVaultSessionSource.App,
      oauthClientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      oauthClientName: "Claude",
      serviceScope: AgentVaultSessionServiceScope.All,
      oauthTokenSessionId: null
    });

    // Action
    const result = await agentVaultSessionDALFactory(h.db).updateLabel(session.id, tn.project.id, "after");

    // Assert
    expect(result).toEqual({ previousLabel: "before", isUpdated: false });
    const stored = await h.db(TableName.AgentVaultSession).where({ id: session.id }).first();
    expect(stored?.label).toBe("before");
    expect(stored?.updatedAt).toEqual(session.updatedAt);
  });

  test("should relabel a token session that still has its owner", async () => {
    // Setup
    const tn = await h.newTenant();
    const session = await insertSession(tn.project.id, tn.admin.id, {
      source: AgentVaultSessionSource.Token,
      tokenHash: randomUUID()
    });

    // Action
    const result = await agentVaultSessionDALFactory(h.db).updateLabel(session.id, tn.project.id, "after");

    // Assert
    expect(result).toEqual({ previousLabel: "before", isUpdated: true });
    const stored = await h.db(TableName.AgentVaultSession).where({ id: session.id }).first();
    expect(stored?.label).toBe("after");
  });
});

describe("agentVaultSessionDAL.findForList", () => {
  const h = setupIntegration();
  const HOUR = 60 * 60 * 1000;

  const seedSessions = async () => {
    const tn = await h.newTenant();
    const now = Date.now();
    const insert = (label: string, hoursOld: number, fields: Record<string, unknown> = {}) => {
      const overrides: Record<string, unknown> = { createdAt: new Date(now - hoursOld * HOUR), ...fields };
      return h.db(TableName.AgentVaultSession).insert({
        projectId: tn.project.id,
        userId: tn.admin.id,
        actorName: "Integration",
        source: AgentVaultSessionSource.Token,
        tokenHash: randomUUID(),
        label,
        ...overrides
      });
    };
    await insert("expired", 1, { expiresAt: new Date(now - HOUR / 2) });
    await insert("revoked", 2, { revokedAt: new Date(now - HOUR) });
    await insert("app signed out", 3, {
      source: AgentVaultSessionSource.App,
      tokenHash: null,
      oauthClientId: "https://claude.ai/oauth/claude-code-client-metadata",
      oauthClientName: "Claude Code",
      serviceScope: AgentVaultSessionServiceScope.All,
      oauthTokenSessionId: null
    });
    await insert("owner deleted", 4, { userId: null });
    await insert("active until tomorrow", 5, { expiresAt: new Date(now + 24 * HOUR) });
    await insert("active for good", 500);
    return tn.project.id;
  };

  const labelsOf = async (
    projectId: string,
    page: { limit: number; offset: number },
    statuses?: AgentVaultSessionStatus[]
  ) => {
    const { sessions, totalCount } = await agentVaultSessionDALFactory(h.db).findForList({
      projectId,
      statuses,
      ...page
    });
    return { labels: sessions.map(({ label }) => label), totalCount };
  };

  test("should list active sessions before newer ones that ended, newest first within each", async () => {
    // Setup
    const projectId = await seedSessions();

    // Action
    const result = await labelsOf(projectId, { limit: 20, offset: 0 });

    // Assert
    expect(result).toEqual({
      labels: ["active until tomorrow", "active for good", "expired", "revoked", "app signed out", "owner deleted"],
      totalCount: 6
    });
  });

  test("should keep that order from one page to the next", async () => {
    // Setup
    const projectId = await seedSessions();

    // Action
    const first = await labelsOf(projectId, { limit: 3, offset: 0 });
    const second = await labelsOf(projectId, { limit: 3, offset: 3 });

    // Assert
    expect(first.labels).toEqual(["active until tomorrow", "active for good", "expired"]);
    expect(second.labels).toEqual(["revoked", "app signed out", "owner deleted"]);
  });

  test("should list newest first unless the filter mixes active sessions with ended ones", async () => {
    // Setup
    const projectId = await seedSessions();
    const page = { limit: 20, offset: 0 };

    // Action
    const revoked = await labelsOf(projectId, page, [AgentVaultSessionStatus.Revoked]);
    const ended = await labelsOf(projectId, page, [AgentVaultSessionStatus.Expired, AgentVaultSessionStatus.Revoked]);
    const mixed = await labelsOf(projectId, page, [AgentVaultSessionStatus.Expired, AgentVaultSessionStatus.Active]);

    // Assert
    expect(revoked.labels).toEqual(["revoked", "app signed out", "owner deleted"]);
    expect(ended.labels).toEqual(["expired", "revoked", "app signed out", "owner deleted"]);
    expect(mixed.labels).toEqual(["active until tomorrow", "active for good", "expired"]);
  });
});
