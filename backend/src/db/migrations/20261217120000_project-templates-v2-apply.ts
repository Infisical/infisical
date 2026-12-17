import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.ProjectTemplateV2, "lastApplyRunId"))) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2, (t) => {
      t.uuid("lastApplyRunId").nullable();
    });
  }

  const hasApplyRunId = await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "applyRunId");
  const hasLastAttemptedRevision = await knex.schema.hasColumn(
    TableName.ProjectTemplateV2ProjectLink,
    "lastAttemptedRevision"
  );
  if (!hasApplyRunId || !hasLastAttemptedRevision) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      // The run that last queued this project. A worker only acts while it still owns the project, so a newer run or a
      // retry supersedes work an older run queued.
      if (!hasApplyRunId) t.uuid("applyRunId").nullable();
      if (!hasLastAttemptedRevision) t.integer("lastAttemptedRevision").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "applyRunId")) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      t.dropColumn("applyRunId");
    });
  }
  if (await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "lastAttemptedRevision")) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      t.dropColumn("lastAttemptedRevision");
    });
  }
  if (await knex.schema.hasColumn(TableName.ProjectTemplateV2, "lastApplyRunId")) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2, (t) => {
      t.dropColumn("lastApplyRunId");
    });
  }
}
