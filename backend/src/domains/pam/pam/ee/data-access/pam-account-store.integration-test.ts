import { randomUUID } from "node:crypto";

import { ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describePamAccountStoreContract } from "../testing/pam-account-store-contract";
import { PamAccountStore } from "./pam-account-store";

describe("PamAccountStore", () => {
  const h = setupIntegration();

  describePamAccountStoreContract("PamAccountStore contract: postgres", async () => {
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id, type: ProjectType.PAM, environments: [] });
    const [template] = await h
      .db(TableName.PamAccountTemplate)
      .insert({ projectId: project.id, name: `template-${project.id}`, type: "postgres" })
      .returning("id");
    return {
      store: new PamAccountStore(poolStoreConnection(h.db, () => h.db)),
      newFolderId: async () => {
        const [folder] = await h
          .db(TableName.PamFolder)
          .insert({ projectId: project.id, name: `folder-${randomUUID()}` })
          .returning("id");
        return folder.id as string;
      },
      addAccount: async (folderId) => {
        const [account] = await h
          .db(TableName.PamAccount)
          .insert({
            projectId: project.id,
            folderId,
            templateId: template.id as string,
            name: `account-${randomUUID()}`,
            encryptedCredentials: Buffer.from("x"),
            encryptedConnectionDetails: Buffer.from("x")
          })
          .returning("id");
        return account.id as string;
      }
    };
  });
});
