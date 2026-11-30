import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.SuperAdmin, "encryptedSlackSigningSecret"))) {
    await knex.schema.alterTable(TableName.SuperAdmin, (t) => {
      t.binary("encryptedSlackSigningSecret");
    });
  }

  if (!(await knex.schema.hasColumn(TableName.SlackIntegrations, "botScopes"))) {
    await knex.schema.alterTable(TableName.SlackIntegrations, (t) => {
      t.specificType("botScopes", "text[]");
    });
  }

  if (!(await knex.schema.hasColumn(TableName.PamFolder, "slackApproversWorkflowIntegrationId"))) {
    await knex.schema.alterTable(TableName.PamFolder, (t) => {
      t.uuid("slackApproversWorkflowIntegrationId");
      t.foreign("slackApproversWorkflowIntegrationId")
        .references("id")
        .inTable(TableName.WorkflowIntegrations)
        .onDelete("SET NULL");
      t.index("slackApproversWorkflowIntegrationId");
      t.boolean("slackApproversAllowDecisions").notNullable().defaultTo(false);
    });
  }

  if (!(await knex.schema.hasTable(TableName.ApprovalRequestSlackMessage))) {
    await knex.schema.createTable(TableName.ApprovalRequestSlackMessage, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("orgId").notNullable();
      t.uuid("approvalRequestId").notNullable();
      t.uuid("userId").notNullable();
      t.uuid("workflowIntegrationId").notNullable();
      t.string("slackUserId").notNullable();
      t.string("slackChannelId").notNullable();
      t.string("messageTs").notNullable();
      t.binary("encryptedMessage").notNullable();
      t.timestamps(true, true, true);
      t.foreign("orgId").references("id").inTable(TableName.Organization).onDelete("CASCADE");
      t.foreign("approvalRequestId").references("id").inTable(TableName.ApprovalRequests).onDelete("CASCADE");
      t.foreign("userId").references("id").inTable(TableName.Users).onDelete("CASCADE");
      t.foreign("workflowIntegrationId").references("id").inTable(TableName.WorkflowIntegrations).onDelete("CASCADE");
      t.index("orgId");
      t.index("approvalRequestId");
      t.index("userId");
      t.index("workflowIntegrationId");
    });
    await createOnUpdateTrigger(knex, TableName.ApprovalRequestSlackMessage);
  }
}

export async function down(knex: Knex): Promise<void> {
  await dropOnUpdateTrigger(knex, TableName.ApprovalRequestSlackMessage);
  await knex.schema.dropTableIfExists(TableName.ApprovalRequestSlackMessage);

  if (await knex.schema.hasColumn(TableName.PamFolder, "slackApproversWorkflowIntegrationId")) {
    await knex.schema.alterTable(TableName.PamFolder, (t) => {
      t.dropForeign("slackApproversWorkflowIntegrationId");
      t.dropIndex("slackApproversWorkflowIntegrationId");
      t.dropColumn("slackApproversWorkflowIntegrationId");
      t.dropColumn("slackApproversAllowDecisions");
    });
  }

  if (await knex.schema.hasColumn(TableName.SlackIntegrations, "botScopes")) {
    await knex.schema.alterTable(TableName.SlackIntegrations, (t) => {
      t.dropColumn("botScopes");
    });
  }

  if (await knex.schema.hasColumn(TableName.SuperAdmin, "encryptedSlackSigningSecret")) {
    await knex.schema.alterTable(TableName.SuperAdmin, (t) => {
      t.dropColumn("encryptedSlackSigningSecret");
    });
  }
}
