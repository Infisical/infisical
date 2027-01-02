import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AgentVaultSessionSource } from "../agent-vault/agent-vault-enums";
import { agentVaultGitHubDALFactory } from "./agent-vault-github-dal";

describe("Agent Vault GitHub lease cleanup", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("prunes cleared orphan leases in bounded batches and preserves history and outstanding revocations", async () => {
    const tenant = await h.newTenant();
    const pendingId = randomUUID();
    const [{ id: sessionId }] = await h
      .db(TableName.AgentVaultSession)
      .insert({
        projectId: tenant.project.id,
        userId: tenant.admin.id,
        actorName: "Integration",
        source: AgentVaultSessionSource.Token,
        tokenHash: randomUUID()
      })
      .returning("id");
    const leases = () => h.db(TableName.AgentVaultGitHubLease);
    const orgId = tenant.org.id;
    await leases().insert([
      { sessionId, orgId, encryptedToken: null },
      { sessionId: pendingId, orgId, encryptedToken: Buffer.from("fixture") },
      ...Array.from({ length: 1001 }, () => ({ sessionId: randomUUID(), orgId, encryptedToken: null }))
    ]);
    const dal = agentVaultGitHubDALFactory(h.db);

    await dal.pruneClearedOrphanLeases();
    const firstBatch = await leases().pluck("sessionId");
    expect(firstBatch).toHaveLength(3);
    expect(firstBatch).toEqual(expect.arrayContaining([sessionId, pendingId]));

    await dal.pruneClearedOrphanLeases();
    expect(await leases().pluck("sessionId")).toEqual(expect.arrayContaining([sessionId, pendingId]));
    expect(await leases().pluck("sessionId")).toHaveLength(2);
  });
});
