import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

const SLACK_TEAM_COMMANDS_INDEX = "slack_integrations_team_id_slash_commands_unique";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.SuperAdmin, "slackCommandsEnabled"))) {
    await knex.schema.alterTable(TableName.SuperAdmin, (t) => {
      t.boolean("slackCommandsEnabled").notNullable().defaultTo(false);
    });
  }

  if (!(await knex.schema.hasColumn(TableName.SlackIntegrations, "slashCommandsEnabled"))) {
    await knex.schema.alterTable(TableName.SlackIntegrations, (t) => {
      t.boolean("slashCommandsEnabled").notNullable().defaultTo(false);
    });
  }
  // One integration per Slack workspace answers /infisical, whichever org it belongs to.
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS ?? ON ?? ("teamId") WHERE "slashCommandsEnabled" = true`, [
    SLACK_TEAM_COMMANDS_INDEX,
    TableName.SlackIntegrations
  ]);

  if (!(await knex.schema.hasTable(TableName.PamAccessRequestSlackMessage))) {
    await knex.schema.createTable(TableName.PamAccessRequestSlackMessage, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("orgId").notNullable();
      t.uuid("approvalRequestId").notNullable().unique();
      t.uuid("userId").notNullable();
      t.uuid("workflowIntegrationId").notNullable();
      t.text("slackUserId").notNullable();
      t.text("slackChannelId").notNullable();
      t.text("messageTs").notNullable();
      t.text("notifiedStatus");
      t.timestamps(true, true, true);
      t.foreign("orgId").references("id").inTable(TableName.Organization).onDelete("CASCADE");
      t.foreign("approvalRequestId").references("id").inTable(TableName.ApprovalRequests).onDelete("CASCADE");
      t.foreign("userId").references("id").inTable(TableName.Users).onDelete("CASCADE");
      t.foreign("workflowIntegrationId").references("id").inTable(TableName.WorkflowIntegrations).onDelete("CASCADE");
      t.index("orgId");
      t.index("userId");
      t.index("workflowIntegrationId");
    });
    await createOnUpdateTrigger(knex, TableName.PamAccessRequestSlackMessage);
  }
}

export async function down(knex: Knex): Promise<void> {
  await dropOnUpdateTrigger(knex, TableName.PamAccessRequestSlackMessage);
  await knex.schema.dropTableIfExists(TableName.PamAccessRequestSlackMessage);

  await knex.raw(`DROP INDEX IF EXISTS ??`, [SLACK_TEAM_COMMANDS_INDEX]);
  if (await knex.schema.hasColumn(TableName.SlackIntegrations, "slashCommandsEnabled")) {
    await knex.schema.alterTable(TableName.SlackIntegrations, (t) => {
      t.dropColumn("slashCommandsEnabled");
    });
  }

  if (await knex.schema.hasColumn(TableName.SuperAdmin, "slackCommandsEnabled")) {
    await knex.schema.alterTable(TableName.SuperAdmin, (t) => {
      t.dropColumn("slackCommandsEnabled");
    });
  }
}
