import { Knex } from "knex";

import { TableName } from "../schemas";

const GATEWAY_COLUMNS = [
  "autoUpdateMode",
  "autoUpdatePinnedVersion",
  "autoUpdateStatus",
  "autoUpdateStatusVersion",
  "autoUpdateStatusMessage",
  "autoUpdateStatusReportedAt"
] as const;

const findGatewayColumns = async (knex: Knex, present: boolean) => {
  const checks = await Promise.all(
    GATEWAY_COLUMNS.map(async (column) => ({
      column,
      exists: await knex.schema.hasColumn(TableName.GatewayV2, column)
    }))
  );
  return new Set(checks.filter((check) => check.exists === present).map((check) => check.column));
};

export async function up(knex: Knex): Promise<void> {
  const missing = await findGatewayColumns(knex, false);
  if (missing.size) {
    await knex.schema.alterTable(TableName.GatewayV2, (t) => {
      if (missing.has("autoUpdateMode")) t.string("autoUpdateMode").notNullable().defaultTo("latest");
      if (missing.has("autoUpdatePinnedVersion")) t.text("autoUpdatePinnedVersion").nullable();
      // Reported by the gateway on every heartbeat, nulls included, like cliVersion. text, not a sized string: a
      // value too wide for the column would fail the heartbeat that writes it.
      if (missing.has("autoUpdateStatus")) t.text("autoUpdateStatus").nullable();
      if (missing.has("autoUpdateStatusVersion")) t.text("autoUpdateStatusVersion").nullable();
      if (missing.has("autoUpdateStatusMessage")) t.text("autoUpdateStatusMessage").nullable();
      if (missing.has("autoUpdateStatusReportedAt")) {
        t.timestamp("autoUpdateStatusReportedAt", { useTz: true }).nullable();
      }
    });
  }

  if (!(await knex.schema.hasColumn(TableName.Organization, "gatewayAutoUpdateEnabled"))) {
    await knex.schema.alterTable(TableName.Organization, (t) => {
      t.boolean("gatewayAutoUpdateEnabled").notNullable().defaultTo(true);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const present = await findGatewayColumns(knex, true);
  if (present.size) {
    await knex.schema.alterTable(TableName.GatewayV2, (t) => {
      for (const column of present) t.dropColumn(column);
    });
  }

  if (await knex.schema.hasColumn(TableName.Organization, "gatewayAutoUpdateEnabled")) {
    await knex.schema.alterTable(TableName.Organization, (t) => {
      t.dropColumn("gatewayAutoUpdateEnabled");
    });
  }
}
