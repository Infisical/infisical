import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { secretClassificationDALFactory } from "./secret-classification-dal";

describe("secretClassificationDAL on Postgres", () => {
  const h = setupIntegration();

  const createSecrets = async (count: number) => {
    const org = await h.factories.organization();
    const { environments } = await h.factories.project({ orgId: org.id });
    const [folder] = await h
      .db(TableName.SecretFolder)
      .insert({ name: "root", envId: environments[0].id, parentId: null })
      .returning("id");
    const rows = await h
      .db(TableName.SecretV2)
      .insert(Array.from({ length: count }, (_, index) => ({ key: `SECRET_${index}`, folderId: folder.id })))
      .returning("id");
    return rows.map((row) => row.id as string);
  };

  const storedTypes = async (secretIds: string[]) => {
    const rows = await h.db(TableName.SecretClassification).whereIn("secretId", secretIds);
    return Object.fromEntries(rows.map((row) => [row.secretId, row.type]));
  };

  describe("secretClassificationDAL.upsertTypes", () => {
    test("should store a secret's type and replace it when the type changes", async () => {
      // Setup
      const [secretId] = await createSecrets(1);
      const dal = secretClassificationDALFactory(h.db);
      await dal.upsertTypes([{ secretId, type: "stripe-access-token" }]);

      // Action
      await dal.upsertTypes([{ secretId, type: "aws-access-token" }]);

      // Assert
      expect(await storedTypes([secretId])).toEqual({ [secretId]: "aws-access-token" });
    });

    test("should skip a secret that no longer exists and still store the rest", async () => {
      // Setup
      const [secretId] = await createSecrets(1);
      const deletedSecretId = randomUUID();

      // Action
      await secretClassificationDALFactory(h.db).upsertTypes([
        { secretId: deletedSecretId, type: "stripe-access-token" },
        { secretId, type: "stripe-access-token" }
      ]);

      // Assert
      expect(await storedTypes([secretId, deletedSecretId])).toEqual({ [secretId]: "stripe-access-token" });
    });

    test("should not rewrite a stored type that has not changed", async () => {
      // Setup
      const [secretId] = await createSecrets(1);
      const dal = secretClassificationDALFactory(h.db);
      await dal.upsertTypes([{ secretId, type: "stripe-access-token" }]);
      const before = await h.db(TableName.SecretClassification).where({ secretId }).first();

      // Action
      await dal.upsertTypes([{ secretId, type: "stripe-access-token" }]);

      // Assert
      const after = await h.db(TableName.SecretClassification).where({ secretId }).first();
      expect(after?.updatedAt).toEqual(before?.updatedAt);
    });
  });

  describe("secretClassificationDAL.deleteBySecretIds", () => {
    test("should delete the types of the given secrets only", async () => {
      // Setup
      const [deletedTypeSecretId, keptTypeSecretId] = await createSecrets(2);
      const dal = secretClassificationDALFactory(h.db);
      await dal.upsertTypes([
        { secretId: deletedTypeSecretId, type: "stripe-access-token" },
        { secretId: keptTypeSecretId, type: "stripe-access-token" }
      ]);

      // Action
      await dal.deleteBySecretIds([deletedTypeSecretId]);

      // Assert
      expect(await storedTypes([deletedTypeSecretId, keptTypeSecretId])).toEqual({
        [keptTypeSecretId]: "stripe-access-token"
      });
    });
  });
});
