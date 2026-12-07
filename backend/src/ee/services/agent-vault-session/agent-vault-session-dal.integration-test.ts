import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AgentVaultSessionServiceScope, AgentVaultSessionSource } from "../agent-vault/agent-vault-enums";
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
