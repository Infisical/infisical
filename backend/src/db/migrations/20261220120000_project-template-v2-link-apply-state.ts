import { Knex } from "knex";

import { TableName } from "../schemas";

// The link's updatedAt moves with every apply status, so when the template was last applied to the project needs its
// own column. Null means it hasn't been applied since the project was created from it.
// queuedRunStartedAt is the apply run that last queued the project, by its start, so only that run's events can write
// the project's result.
export async function up(knex: Knex): Promise<void> {
  const hasAppliedAt = await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "appliedAt");
  const hasQueuedRunStartedAt = await knex.schema.hasColumn(
    TableName.ProjectTemplateV2ProjectLink,
    "queuedRunStartedAt"
  );
  if (!hasAppliedAt || !hasQueuedRunStartedAt) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      if (!hasAppliedAt) t.timestamp("appliedAt", { useTz: true }).nullable();
      if (!hasQueuedRunStartedAt) t.timestamp("queuedRunStartedAt", { useTz: true }).nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasAppliedAt = await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "appliedAt");
  const hasQueuedRunStartedAt = await knex.schema.hasColumn(
    TableName.ProjectTemplateV2ProjectLink,
    "queuedRunStartedAt"
  );
  if (hasAppliedAt || hasQueuedRunStartedAt) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      if (hasAppliedAt) t.dropColumn("appliedAt");
      if (hasQueuedRunStartedAt) t.dropColumn("queuedRunStartedAt");
    });
  }
}
