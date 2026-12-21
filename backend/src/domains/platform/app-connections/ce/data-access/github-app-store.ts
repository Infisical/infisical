import { TableName, TGithubApps } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

import { GitHubApp, toGitHubAppInstanceType } from "../models/github-app";
import { TGitHubAppStore } from "../services/dependencies";

const fromRow = (row: TGithubApps) =>
  GitHubApp.restore({
    id: row.id,
    orgId: row.orgId,
    projectId: row.projectId ?? null,
    name: row.name,
    appId: row.appId,
    clientId: row.clientId,
    encryptedClientSecret: row.encryptedClientSecret,
    encryptedPrivateKey: row.encryptedPrivateKey,
    slug: row.slug,
    owner: row.owner ?? null,
    host: row.host ?? null,
    instanceType: toGitHubAppInstanceType(row.instanceType),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

export class GitHubAppStore implements TGitHubAppStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, orgId: string, options?: TReadOptions): Promise<GitHubApp | null> {
    try {
      const row = await this.connection.reader(options)(TableName.GitHubApp).where({ id, orgId }).first();
      return row ? fromRow(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "GitHubApp: findById" });
    }
  }

  async findByName(
    { orgId, projectId, name }: { orgId: string; projectId: string | null; name: string },
    options?: TReadOptions
  ): Promise<GitHubApp | null> {
    try {
      const row = await this.connection.reader(options)(TableName.GitHubApp).where({ orgId, projectId, name }).first();
      return row ? fromRow(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "GitHubApp: findByName" });
    }
  }

  async listByScope(
    { orgId, projectId }: { orgId: string; projectId: string | null },
    options?: TReadOptions
  ): Promise<GitHubApp[]> {
    try {
      const rows = await this.connection.reader(options)(TableName.GitHubApp).where({ orgId, projectId });
      return rows.map(fromRow);
    } catch (error) {
      throw new DatabaseError({ error, name: "GitHubApp: listByScope" });
    }
  }

  async lockForUpdate(id: string, orgId: string): Promise<GitHubApp | null> {
    try {
      const row = await this.connection.writer()(TableName.GitHubApp).where({ id, orgId }).forUpdate().first();
      return row ? fromRow(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "GitHubApp: lockForUpdate" });
    }
  }

  async insertIfNameFree(app: GitHubApp): Promise<GitHubApp | null> {
    try {
      // DB sets the timestamps so they follow its clock, not the pod's.
      const { createdAt, updatedAt, ...columns } = app.toJSON();
      // No conflict target, so it covers both the (orgId, projectId, name) constraint and the partial index that
      // makes org app names unique, which the constraint misses because projectId is null.
      const [row] = await this.connection
        .writer()(TableName.GitHubApp)
        .insert(columns)
        .onConflict()
        .ignore()
        .returning("*");
      return row ? fromRow(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "GitHubApp: insertIfNameFree" });
    }
  }

  async delete(app: GitHubApp): Promise<void> {
    try {
      await this.connection.writer()(TableName.GitHubApp).where({ id: app.id, orgId: app.orgId }).delete();
    } catch (error) {
      // A connection linked to the app after the caller counted its links.
      if (hasPostgresErrorCode(error, DatabaseErrorCode.ForeignKeyViolation)) {
        throw new RuleViolationError({
          message: `Cannot delete GitHub App "${app.name}" while it is in use by a connection. Remove those connections first.`,
          cause: error
        });
      }
      throw new DatabaseError({ error, name: "GitHubApp: delete" });
    }
  }
}
