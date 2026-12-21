import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresConstraintViolation } from "@app/lib/errors/postgres";
import { orgTreeIds } from "@app/lib/knex";

import { WorkflowIntegrationProvider, WorkflowIntegrationStatus } from "../models/enums";
import { WorkflowIntegration } from "../models/workflow-integration";
import { TWorkflowIntegrationFilter, TWorkflowIntegrationStore } from "../services/dependencies";

type TJoinedRow = {
  id: string;
  orgId: string;
  slug: string;
  description: string | null;
  integration: string;
  status: string;
  slackTeamId: string | null;
  slackTeamName: string | null;
  slackUserId: string | null;
  slackAppId: string | null;
  slackBotId: string | null;
  slackBotUserId: string | null;
  slackBotScopes: string[] | null;
  slackEncryptedBotAccessToken: Buffer | null;
  slackSlashCommandsEnabled: boolean | null;
  teamsTenantId: string | null;
  teamsInternalTeamsAppId: string | null;
  teamsEncryptedAccessToken: Buffer | null;
  teamsAccessTokenExpiresAt: Date | null;
  teamsEncryptedBotAccessToken: Buffer | null;
  teamsBotAccessTokenExpiresAt: Date | null;
};

const toModel = (row: TJoinedRow): WorkflowIntegration => {
  const base = {
    id: row.id,
    orgId: row.orgId,
    slug: row.slug,
    description: row.description,
    status: row.status as WorkflowIntegrationStatus
  };
  if (row.integration === WorkflowIntegrationProvider.Slack) {
    return WorkflowIntegration.restore({
      ...base,
      provider: WorkflowIntegrationProvider.Slack,
      slack: {
        teamId: row.slackTeamId as string,
        teamName: row.slackTeamName as string,
        slackUserId: row.slackUserId as string,
        slackAppId: row.slackAppId as string,
        slackBotId: row.slackBotId as string,
        slackBotUserId: row.slackBotUserId as string,
        botScopes: row.slackBotScopes ?? [],
        encryptedBotAccessToken: row.slackEncryptedBotAccessToken as Buffer,
        slashCommandsEnabled: Boolean(row.slackSlashCommandsEnabled)
      }
    });
  }
  return WorkflowIntegration.restore({
    ...base,
    provider: WorkflowIntegrationProvider.MicrosoftTeams,
    microsoftTeams: {
      tenantId: row.teamsTenantId as string,
      internalTeamsAppId: row.teamsInternalTeamsAppId,
      encryptedAccessToken: row.teamsEncryptedAccessToken,
      accessTokenExpiresAt: row.teamsAccessTokenExpiresAt,
      encryptedBotAccessToken: row.teamsEncryptedBotAccessToken,
      botAccessTokenExpiresAt: row.teamsBotAccessTokenExpiresAt
    }
  });
};

// Provider rows share the id of their workflow_integrations row, and an integration has exactly one of them.
const joined = (knex: Knex) =>
  knex(TableName.WorkflowIntegrations)
    .leftJoin(TableName.SlackIntegrations, `${TableName.SlackIntegrations}.id`, `${TableName.WorkflowIntegrations}.id`)
    .leftJoin(
      TableName.MicrosoftTeamsIntegrations,
      `${TableName.MicrosoftTeamsIntegrations}.id`,
      `${TableName.WorkflowIntegrations}.id`
    )
    .select(
      knex.ref("id").withSchema(TableName.WorkflowIntegrations),
      knex.ref("orgId").withSchema(TableName.WorkflowIntegrations),
      knex.ref("slug").withSchema(TableName.WorkflowIntegrations),
      knex.ref("description").withSchema(TableName.WorkflowIntegrations),
      knex.ref("integration").withSchema(TableName.WorkflowIntegrations),
      knex.ref("status").withSchema(TableName.WorkflowIntegrations),
      knex.ref("teamId").withSchema(TableName.SlackIntegrations).as("slackTeamId"),
      knex.ref("teamName").withSchema(TableName.SlackIntegrations).as("slackTeamName"),
      knex.ref("slackUserId").withSchema(TableName.SlackIntegrations),
      knex.ref("slackAppId").withSchema(TableName.SlackIntegrations),
      knex.ref("slackBotId").withSchema(TableName.SlackIntegrations),
      knex.ref("slackBotUserId").withSchema(TableName.SlackIntegrations),
      knex.ref("botScopes").withSchema(TableName.SlackIntegrations).as("slackBotScopes"),
      knex.ref("encryptedBotAccessToken").withSchema(TableName.SlackIntegrations).as("slackEncryptedBotAccessToken"),
      knex.ref("slashCommandsEnabled").withSchema(TableName.SlackIntegrations).as("slackSlashCommandsEnabled"),
      knex.ref("tenantId").withSchema(TableName.MicrosoftTeamsIntegrations).as("teamsTenantId"),
      knex.ref("internalTeamsAppId").withSchema(TableName.MicrosoftTeamsIntegrations).as("teamsInternalTeamsAppId"),
      knex.ref("encryptedAccessToken").withSchema(TableName.MicrosoftTeamsIntegrations).as("teamsEncryptedAccessToken"),
      knex.ref("accessTokenExpiresAt").withSchema(TableName.MicrosoftTeamsIntegrations).as("teamsAccessTokenExpiresAt"),
      knex
        .ref("encryptedBotAccessToken")
        .withSchema(TableName.MicrosoftTeamsIntegrations)
        .as("teamsEncryptedBotAccessToken"),
      knex
        .ref("botAccessTokenExpiresAt")
        .withSchema(TableName.MicrosoftTeamsIntegrations)
        .as("teamsBotAccessTokenExpiresAt")
    );

const oldestFirst = <T extends Knex.QueryBuilder>(query: T): T =>
  query
    .orderBy(`${TableName.WorkflowIntegrations}.createdAt`, "asc")
    .orderBy(`${TableName.WorkflowIntegrations}.id`, "asc") as T;

const SLUG_CONSTRAINT = "workflow_integrations_orgid_slug_unique";

const SLASH_COMMANDS_CONSTRAINT = "slack_integrations_team_id_slash_commands_unique";

export const SLASH_COMMANDS_TAKEN_MESSAGE =
  "Another Slack integration already answers /infisical in this Slack workspace. Turn slash commands off there first.";

const slugConflictOr = (error: unknown, slug: string, name: string) => {
  if (hasPostgresConstraintViolation(error, DatabaseErrorCode.UniqueViolation, SLUG_CONSTRAINT)) {
    return new StateConflictError({
      message: `A workflow integration with the slug '${slug}' already exists in this organization.`,
      cause: error
    });
  }
  if (hasPostgresConstraintViolation(error, DatabaseErrorCode.UniqueViolation, SLASH_COMMANDS_CONSTRAINT)) {
    return new StateConflictError({ message: SLASH_COMMANDS_TAKEN_MESSAGE, cause: error });
  }
  return new DatabaseError({ error, name });
};

export class WorkflowIntegrationStore implements TWorkflowIntegrationStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<WorkflowIntegration | null> {
    try {
      const row = (await joined(this.connection.reader(options))
        .where(`${TableName.WorkflowIntegrations}.id`, id)
        .first()) as TJoinedRow | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find workflow integration" });
    }
  }

  async findByIdForUpdate(id: string): Promise<WorkflowIntegration | null> {
    try {
      // Every write goes through save, which updates the parent too, so locking the parent covers the provider row.
      // The lock is its own statement: a locking join that waited re-reads only the locked row, and would return the
      // provider row as it was before the transaction it waited on committed.
      const knex = this.connection.writer();
      const locked = await knex(TableName.WorkflowIntegrations).where({ id }).select("id").forUpdate().first();
      if (!locked) return null;
      const row = (await joined(knex).where(`${TableName.WorkflowIntegrations}.id`, id).first()) as
        | TJoinedRow
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find workflow integration for update" });
    }
  }

  async listByOrg(
    orgId: string,
    filter?: TWorkflowIntegrationFilter,
    options?: TReadOptions
  ): Promise<WorkflowIntegration[]> {
    try {
      const query = joined(this.connection.reader(options)).where(`${TableName.WorkflowIntegrations}.orgId`, orgId);
      if (filter?.provider) query.where(`${TableName.WorkflowIntegrations}.integration`, filter.provider);
      if (filter?.status) query.where(`${TableName.WorkflowIntegrations}.status`, filter.status);
      const rows = (await oldestFirst(query)) as TJoinedRow[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List workflow integrations by org" });
    }
  }

  async listByIds(ids: string[], options?: TReadOptions): Promise<WorkflowIntegration[]> {
    if (!ids.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await oldestFirst(
        joined(knex).where(inList(knex, `${TableName.WorkflowIntegrations}.id`, ids, "uuid"))
      )) as TJoinedRow[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List workflow integrations by ids" });
    }
  }

  async countInOrgTreeOf(orgId: string, options?: TReadOptions): Promise<number> {
    try {
      const knex = this.connection.reader(options);
      const result = await knex(TableName.WorkflowIntegrations)
        .whereIn("orgId", orgTreeIds(knex, orgId))
        .count({ count: "id" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count workflow integrations in org tree" });
    }
  }

  async listMicrosoftTeamsByTenantId(tenantId: string, options?: TReadOptions): Promise<WorkflowIntegration[]> {
    try {
      const rows = (await oldestFirst(
        joined(this.connection.reader(options))
          .where(`${TableName.WorkflowIntegrations}.integration`, WorkflowIntegrationProvider.MicrosoftTeams)
          .where(`${TableName.MicrosoftTeamsIntegrations}.tenantId`, tenantId)
      )) as TJoinedRow[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List Microsoft Teams integrations by tenant" });
    }
  }

  async findSlackWithSlashCommandsByTeamId(
    teamId: string,
    options?: TReadOptions
  ): Promise<WorkflowIntegration | null> {
    try {
      const row = (await joined(this.connection.reader(options))
        .where(`${TableName.WorkflowIntegrations}.integration`, WorkflowIntegrationProvider.Slack)
        .where(`${TableName.SlackIntegrations}.teamId`, teamId)
        .where(`${TableName.SlackIntegrations}.slashCommandsEnabled`, true)
        .first()) as TJoinedRow | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find Slack integration answering slash commands" });
    }
  }

  async create(integration: WorkflowIntegration): Promise<void> {
    const record = integration.toJSON();
    try {
      const knex = this.connection.writer();
      await knex(TableName.WorkflowIntegrations).insert({
        id: record.id,
        orgId: record.orgId,
        slug: record.slug,
        description: record.description,
        integration: record.provider,
        status: record.status
      } as never);
      if (record.provider === WorkflowIntegrationProvider.Slack) {
        await knex(TableName.SlackIntegrations).insert({ id: record.id, ...record.slack } as never);
      } else {
        await knex(TableName.MicrosoftTeamsIntegrations).insert({ id: record.id, ...record.microsoftTeams } as never);
      }
    } catch (error) {
      throw slugConflictOr(error, record.slug, "Create workflow integration");
    }
  }

  async save(integration: WorkflowIntegration): Promise<void> {
    const record = integration.toJSON();
    try {
      const knex = this.connection.writer();
      await knex(TableName.WorkflowIntegrations)
        .where({ id: record.id })
        .update({ slug: record.slug, description: record.description, status: record.status });
      if (record.provider === WorkflowIntegrationProvider.Slack) {
        await knex(TableName.SlackIntegrations).where({ id: record.id }).update(record.slack);
      } else {
        await knex(TableName.MicrosoftTeamsIntegrations).where({ id: record.id }).update(record.microsoftTeams);
      }
    } catch (error) {
      throw slugConflictOr(error, record.slug, "Save workflow integration");
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.WorkflowIntegrations).where({ id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete workflow integration" });
    }
  }
}
