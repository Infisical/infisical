import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TableName.IacCloudCredential)) return;

  await knex.schema.createTable(TableName.IacCloudCredential, (t) => {
    t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
    t.string("projectId").notNullable();
    t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
    // Null is the project's credential, which every stack of the project uses unless it sets its own.
    t.uuid("stackId");
    t.foreign("stackId").references("id").inTable(TableName.IacStack).onDelete("CASCADE");
    t.string("provider", 32).notNullable();
    t.uuid("appConnectionId").notNullable();
    t.foreign("appConnectionId").references("id").inTable(TableName.AppConnection).onDelete("CASCADE");
    t.index("appConnectionId");
    // Null plans with the same connection as applies. Deleting the plan connection removes the credentials rather
    // than clearing this, which would hand plans the apply role.
    t.uuid("planAppConnectionId");
    t.foreign("planAppConnectionId").references("id").inTable(TableName.AppConnection).onDelete("CASCADE");
    t.index("planAppConnectionId");
    t.string("region", 32).notNullable();
    t.integer("sessionDurationSeconds").notNullable();
    t.timestamps(true, true, true);
  });
  await knex.raw(
    `CREATE UNIQUE INDEX "iac_cloud_credentials_project_provider_unique" ON ?? ("projectId", "provider") WHERE "stackId" IS NULL`,
    [TableName.IacCloudCredential]
  );
  await knex.raw(
    `CREATE UNIQUE INDEX "iac_cloud_credentials_stack_provider_unique" ON ?? ("stackId", "provider") WHERE "stackId" IS NOT NULL`,
    [TableName.IacCloudCredential]
  );
  // The partial index above only covers project credentials.
  await knex.schema.alterTable(TableName.IacCloudCredential, (t) => {
    t.index("projectId");
  });
  await createOnUpdateTrigger(knex, TableName.IacCloudCredential);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TableName.IacCloudCredential);
  await dropOnUpdateTrigger(knex, TableName.IacCloudCredential);
}
