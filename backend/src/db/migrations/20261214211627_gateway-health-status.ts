import { Knex } from "knex";

import { TableName } from "../schemas";

const COLUMNS = ["reportedStatus", "reportedStatusAt", "probeStatus", "probeStatusAt"] as const;

export async function up(knex: Knex): Promise<void> {
  const missing: string[] = [];
  for (const column of COLUMNS) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await knex.schema.hasColumn(TableName.GatewayV2, column))) missing.push(column);
  }
  if (missing.length === 0) return;

  await knex.schema.alterTable(TableName.GatewayV2, (t) => {
    if (missing.includes("reportedStatus")) t.jsonb("reportedStatus").nullable();
    if (missing.includes("reportedStatusAt")) t.timestamp("reportedStatusAt", { useTz: true }).nullable();
    if (missing.includes("probeStatus")) t.jsonb("probeStatus").nullable();
    if (missing.includes("probeStatusAt")) t.timestamp("probeStatusAt", { useTz: true }).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  const present: string[] = [];
  for (const column of COLUMNS) {
    // eslint-disable-next-line no-await-in-loop
    if (await knex.schema.hasColumn(TableName.GatewayV2, column)) present.push(column);
  }
  if (present.length === 0) return;

  await knex.schema.alterTable(TableName.GatewayV2, (t) => {
    present.forEach((column) => t.dropColumn(column));
  });
}
