import { Knex } from "knex";

import { TableName } from "../schemas";

// The link's updatedAt moves with every apply status, so when the template was last applied to the project needs its
// own column. Null means it hasn't been applied since the project was created from it.
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "appliedAt"))) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      t.timestamp("appliedAt", { useTz: true }).nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.ProjectTemplateV2ProjectLink, "appliedAt")) {
    await knex.schema.alterTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      t.dropColumn("appliedAt");
    });
  }
}
