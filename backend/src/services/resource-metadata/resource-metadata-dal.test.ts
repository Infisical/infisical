import knex from "knex";
import { vi } from "vitest";

import { TDbClient } from "@app/db";

import { resourceMetadataDALFactory } from "./resource-metadata-dal";
import { SecretMetadataSearchLogicalOperator, SecretMetadataSearchOperator } from "./resource-metadata-types";

type TKnexClientQuery = { query: (connection: unknown, statement: unknown) => Promise<unknown> };

describe("metadata candidate SQL scope", () => {
  test.each(["searchSecretMetadata", "searchSecretMetadataWithEncryptedValues"] as const)(
    "%s scopes root searches by project and environment without a folder ID list",
    async (method) => {
      const db = knex({ client: "pg" });
      vi.spyOn(db.client, "acquireConnection").mockResolvedValue({});
      vi.spyOn(db.client, "releaseConnection").mockResolvedValue(undefined);
      const query = vi
        .spyOn(db.client as TKnexClientQuery, "query")
        .mockImplementation(async (_connection, statement) => ({
          ...(statement as object),
          response: { rows: [], command: "SELECT" }
        }));
      await resourceMetadataDALFactory(db as TDbClient)[method](
        {
          orgId: "org",
          projectId: "project",
          filters: [{ key: "team", value: "platform", operator: SecretMetadataSearchOperator.Is }],
          operator: SecretMetadataSearchLogicalOperator.And,
          environments: ["dev"],
          limit: 100
        },
        db
      );
      const statement = query.mock.calls[0][1] as { sql: string; bindings: unknown[] };
      expect(statement.sql).toMatch(/"projectId" = \?.*"isReserved" = \?.*"slug" in \(\?\).*limit \?/);
      expect(statement.sql).toMatch(/^with recursive "metadata_search_folders"/);
      expect(statement.sql).toContain('"root"."parentId" is null');
      expect(statement.sql).toContain('"child"."envId" = "metadata_search_folders"."envId"');
      expect(statement.sql).toContain('"child"."isReserved" = ?');
      expect(statement.sql).toContain('"folderId" in (select "id" from "metadata_search_folders")');
      expect(statement.sql).toContain(" union ");
      expect(statement.sql).not.toContain("union all");
      expect(statement.sql).not.toMatch(/"folderId" in \(\?/);
      expect(statement.bindings).toEqual(expect.arrayContaining(["org", "project", false, "dev", 100]));
      await db.destroy();
    }
  );

  test.each(["searchSecretMetadata", "searchSecretMetadataWithEncryptedValues"] as const)(
    "%s constrains folders before the candidate limit",
    async (method) => {
      const db = knex({ client: "pg" });
      vi.spyOn(db.client, "acquireConnection").mockResolvedValue({});
      vi.spyOn(db.client, "releaseConnection").mockResolvedValue(undefined);
      const query = vi
        .spyOn(db.client as TKnexClientQuery, "query")
        .mockImplementation(async (_connection, statement) => ({
          ...(statement as object),
          response: { rows: [], command: "SELECT" }
        }));
      const dal = resourceMetadataDALFactory(db as TDbClient);
      await dal[method](
        {
          orgId: "org",
          projectId: "project",
          filters: [{ key: "team", value: "platform", operator: SecretMetadataSearchOperator.Is }],
          operator: SecretMetadataSearchLogicalOperator.And,
          folderIds: ["parent", "child"],
          tagSlugs: ["backend"],
          limit: 100
        },
        db
      );
      const statement = query.mock.calls[0][1] as { sql: string; bindings: unknown[] };
      expect(statement.sql).toMatch(/"folderId" in \(\?, \?\).*limit \?/);
      expect(statement.bindings).toEqual(expect.arrayContaining(["org", "project", "parent", "child", "backend", 100]));
      expect(statement.sql).not.toContain("encryptedSecretValue");
      await db.destroy();
    }
  );
});
