import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.ProjectTemplateV2))) {
    await knex.schema.createTable(TableName.ProjectTemplateV2, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("orgId").notNullable();
      t.foreign("orgId").references("id").inTable(TableName.Organization).onDelete("CASCADE");
      t.string("name", 64).notNullable();
      t.string("description").nullable();
      t.string("type").notNullable();
      // Incremented on every save that changes the template; writes based on an older revision are refused.
      t.integer("revision").notNullable().defaultTo(1);
      t.jsonb("definition").notNullable();
      t.integer("lastAppliedRevision").nullable();
      t.timestamp("lastAppliedAt", { useTz: true }).nullable();
      t.string("lastAppliedByActorType").nullable();
      // No foreign key: the actor is a user or a machine identity.
      t.uuid("lastAppliedByActorId").nullable();
      t.timestamps(true, true, true);
      t.unique(["orgId", "name"]);
    });
    await createOnUpdateTrigger(knex, TableName.ProjectTemplateV2);
  }

  if (!(await knex.schema.hasTable(TableName.ProjectTemplateV2ProjectLink))) {
    await knex.schema.createTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      t.string("projectId").primary();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.uuid("templateId").notNullable();
      t.foreign("templateId").references("id").inTable(TableName.ProjectTemplateV2).onDelete("CASCADE");
      t.index("templateId");
      t.string("status").notNullable();
      t.integer("appliedRevision").nullable();
      t.text("lastError").nullable();
      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.ProjectTemplateV2ProjectLink);
  }

  if (!(await knex.schema.hasTable(TableName.ProjectTemplateV2ResourceLink))) {
    await knex.schema.createTable(TableName.ProjectTemplateV2ResourceLink, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("templateId").notNullable();
      t.foreign("templateId").references("id").inTable(TableName.ProjectTemplateV2).onDelete("CASCADE");
      t.index("templateId");
      t.string("projectId").notNullable();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.string("resourceType").notNullable();
      // No foreign key: resourceType decides which table resourceId points at.
      t.uuid("resourceId").notNullable();
      t.uuid("templateItemId").notNullable();
      t.timestamps(true, true, true);
      t.unique(["projectId", "templateItemId"]);
      t.unique(["projectId", "resourceType", "resourceId"]);
    });
    await createOnUpdateTrigger(knex, TableName.ProjectTemplateV2ResourceLink);
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    TableName.ProjectTemplateV2ResourceLink,
    TableName.ProjectTemplateV2ProjectLink,
    TableName.ProjectTemplateV2
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await dropOnUpdateTrigger(knex, table);
    // eslint-disable-next-line no-await-in-loop
    await knex.schema.dropTableIfExists(table);
  }
}
