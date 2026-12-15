import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.ProjectTemplatesV2))) {
    await knex.schema.createTable(TableName.ProjectTemplatesV2, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("orgId").notNullable();
      t.foreign("orgId").references("id").inTable(TableName.Organization).onDelete("CASCADE");
      t.index("orgId");
      t.string("name").notNullable();
      t.string("description").nullable();
      t.string("type").notNullable();
      t.integer("revision").notNullable().defaultTo(1);
      t.jsonb("definition").notNullable();
      t.integer("lastAppliedRevision").nullable();
      t.timestamp("lastAppliedAt", { useTz: true }).nullable();
      t.string("lastAppliedByActorType").nullable();
      t.uuid("lastAppliedByActorId").nullable();
      t.timestamps(true, true, true);
    });

    await createOnUpdateTrigger(knex, TableName.ProjectTemplatesV2);
  }

  if (!(await knex.schema.hasTable(TableName.ProjectTemplateV2ProjectLinks))) {
    await knex.schema.createTable(TableName.ProjectTemplateV2ProjectLinks, (t) => {
      t.string("projectId").primary();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.uuid("templateId").notNullable();
      t.foreign("templateId").references("id").inTable(TableName.ProjectTemplatesV2).onDelete("CASCADE");
      t.index("templateId");
      t.string("status").notNullable();
      t.integer("appliedRevision").nullable();
      t.text("lastError").nullable();
      t.timestamps(true, true, true);
    });

    await createOnUpdateTrigger(knex, TableName.ProjectTemplateV2ProjectLinks);
  }

  if (!(await knex.schema.hasTable(TableName.ProjectTemplateV2ResourceLinks))) {
    await knex.schema.createTable(TableName.ProjectTemplateV2ResourceLinks, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("templateId").notNullable();
      t.foreign("templateId").references("id").inTable(TableName.ProjectTemplatesV2).onDelete("CASCADE");
      t.index("templateId");
      // The unique key below leads with projectId, so it also serves as the foreign key's index.
      t.string("projectId").notNullable();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.string("resourceType").notNullable();
      t.uuid("resourceId").notNullable();
      t.uuid("templateItemId").notNullable();
      t.timestamps(true, true, true);
      t.unique(["projectId", "templateItemId"]);
      t.index(["resourceType", "resourceId"]);
    });

    await createOnUpdateTrigger(knex, TableName.ProjectTemplateV2ResourceLinks);
  }
}

export async function down(knex: Knex): Promise<void> {
  await dropOnUpdateTrigger(knex, TableName.ProjectTemplateV2ResourceLinks);
  await knex.schema.dropTableIfExists(TableName.ProjectTemplateV2ResourceLinks);

  await dropOnUpdateTrigger(knex, TableName.ProjectTemplateV2ProjectLinks);
  await knex.schema.dropTableIfExists(TableName.ProjectTemplateV2ProjectLinks);

  await dropOnUpdateTrigger(knex, TableName.ProjectTemplatesV2);
  await knex.schema.dropTableIfExists(TableName.ProjectTemplatesV2);
}
