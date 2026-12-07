import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasSkippedAccounts = await knex.schema.hasColumn(TableName.PamDiscoverySourceRun, "skippedAccountCount");
  const hasSkippedDependencies = await knex.schema.hasColumn(TableName.PamDiscoverySourceRun, "skippedDependencyCount");
  if (!hasSkippedAccounts || !hasSkippedDependencies) {
    await knex.schema.alterTable(TableName.PamDiscoverySourceRun, (t) => {
      if (!hasSkippedAccounts) t.integer("skippedAccountCount").nullable();
      if (!hasSkippedDependencies) t.integer("skippedDependencyCount").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasSkippedAccounts = await knex.schema.hasColumn(TableName.PamDiscoverySourceRun, "skippedAccountCount");
  const hasSkippedDependencies = await knex.schema.hasColumn(TableName.PamDiscoverySourceRun, "skippedDependencyCount");
  await knex.schema.alterTable(TableName.PamDiscoverySourceRun, (t) => {
    if (hasSkippedAccounts) t.dropColumn("skippedAccountCount");
    if (hasSkippedDependencies) t.dropColumn("skippedDependencyCount");
  });
}
