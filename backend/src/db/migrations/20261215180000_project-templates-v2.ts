import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

const V2_COLUMNS = [
  "version",
  "revision",
  "definition",
  "lastAppliedRevision",
  "lastAppliedAt",
  "lastAppliedByActorType",
  "lastAppliedByActorId"
] as const;

const V2_NAME_INDEX = "project_templates_v2_org_id_name_unique";

export async function up(knex: Knex): Promise<void> {
  const hasVersion = await knex.schema.hasColumn(TableName.ProjectTemplates, "version");
  if (!hasVersion) {
    await knex.schema.alterTable(TableName.ProjectTemplates, (t) => {
      // 1 is the original create-only template, 2 a template that stays linked to the projects created from it.
      t.integer("version").notNullable().defaultTo(1);
      // Incremented on every save that changes a v2 template; writes based on an older revision are refused.
      t.integer("revision").notNullable().defaultTo(1);
      t.jsonb("definition").nullable();
      t.integer("lastAppliedRevision").nullable();
      t.timestamp("lastAppliedAt", { useTz: true }).nullable();
      t.string("lastAppliedByActorType").nullable();
      // No foreign key: the actor is a user or a machine identity.
      t.uuid("lastAppliedByActorId").nullable();
    });
    // v1 names were never unique in the database, so only v2 rows get the constraint.
    await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS ?? ON ?? ("orgId", "name") WHERE "version" = 2`, [
      V2_NAME_INDEX,
      TableName.ProjectTemplates
    ]);
  }

  if (!(await knex.schema.hasTable(TableName.ProjectTemplateV2ProjectLink))) {
    await knex.schema.createTable(TableName.ProjectTemplateV2ProjectLink, (t) => {
      t.string("projectId").primary();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.uuid("templateId").notNullable();
      t.foreign("templateId").references("id").inTable(TableName.ProjectTemplates).onDelete("CASCADE");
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
      t.foreign("templateId").references("id").inTable(TableName.ProjectTemplates).onDelete("CASCADE");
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
  for (const table of [TableName.ProjectTemplateV2ResourceLink, TableName.ProjectTemplateV2ProjectLink]) {
    // eslint-disable-next-line no-await-in-loop
    await dropOnUpdateTrigger(knex, table);
    // eslint-disable-next-line no-await-in-loop
    await knex.schema.dropTableIfExists(table);
  }

  if (await knex.schema.hasColumn(TableName.ProjectTemplates, "version")) {
    // v2 templates can't be read as v1 ones.
    await knex(TableName.ProjectTemplates).where("version", 2).delete();
    await knex.raw(`DROP INDEX IF EXISTS ??`, [V2_NAME_INDEX]);
    await knex.schema.alterTable(TableName.ProjectTemplates, (t) => {
      t.dropColumns(...V2_COLUMNS);
    });
  }
}
