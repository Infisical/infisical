import { randomUUID } from "node:crypto";

import { ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { PamInstanceCountStore } from "./pam-instance-count-store";

describe("PamInstanceCountStore", () => {
  // The counts are instance-wide, so exact deltas need a database no other file writes to.
  const h = setupIntegration({ freshDatabase: true });

  const getCounts = () => new PamInstanceCountStore(poolStoreConnection(h.db, () => h.db)).getInstanceCounts();

  const pamProject = async () => {
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id, type: ProjectType.PAM, environments: [] });
    return project.id;
  };

  const accounts = async (projectId: string, type: string, count: number) => {
    const [template] = await h
      .db(TableName.PamAccountTemplate)
      .insert({ projectId, name: `template-${randomUUID()}`, type })
      .returning("id");
    await h.db(TableName.PamAccount).insert(
      Array.from({ length: count }, () => ({
        projectId,
        templateId: template.id as string,
        name: `account-${randomUUID()}`,
        encryptedCredentials: Buffer.from("x"),
        encryptedConnectionDetails: Buffer.from("x")
      }))
    );
  };

  test("should count resources and accounts, grouping accounts of every project by their template's type", async () => {
    // Setup
    const before = await getCounts();
    const first = await pamProject();
    const second = await pamProject();
    await accounts(first, "postgres", 2);
    await accounts(second, "postgres", 1);
    await accounts(second, "ssh", 1);
    await h.db(TableName.PamResource).insert({
      projectId: first,
      name: "resource",
      resourceType: "ssh",
      encryptedConnectionDetails: Buffer.from("x")
    });

    // Action
    const after = await getCounts();

    // Assert
    expect(before.pamAccountTypeBreakdown).toEqual({});
    expect(after.pamResources - before.pamResources).toBe(1);
    expect(after.pamAccounts - before.pamAccounts).toBe(4);
    expect(after.pamAccountTypeBreakdown).toEqual({ postgres: 3, ssh: 1 });
  });
});
