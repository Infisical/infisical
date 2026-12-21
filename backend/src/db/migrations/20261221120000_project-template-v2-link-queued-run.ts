import { Knex } from "knex";

import { TableName } from "../schemas";

// The apply run that last queued the project, by its start, so only that run's events can write the project's result.
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "queuedRunStartedAt"))) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      t.timestamp("queuedRunStartedAt", { useTz: true }).nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "queuedRunStartedAt")) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      t.dropColumn("queuedRunStartedAt");
    });
  }
}
