import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

const TABLES = [
  TableName.IacRunLog,
  TableName.IacRunJob,
  TableName.IacStateVersion,
  TableName.IacRun,
  TableName.IacVariable,
  TableName.IacVcsConnection,
  TableName.IacProjectSettings
];

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.IacProjectSettings))) {
    await knex.schema.createTable(TableName.IacProjectSettings, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.string("projectId").notNullable().unique();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.uuid("orgId").notNullable();
      t.foreign("orgId").references("id").inTable(TableName.Organization).onDelete("CASCADE");
      t.index("orgId");
      t.string("engine", 32).notNullable();
      t.string("engineVersion", 32).notNullable();
      t.string("customImage", 512);
      t.text("customCommand");
      t.string("workingDirectory", 512).notNullable().defaultTo("");
      t.boolean("autoApply").notNullable().defaultTo(false);
      t.uuid("gatewayId");
      t.foreign("gatewayId").references("id").inTable(TableName.GatewayV2).onDelete("SET NULL");
      t.index("gatewayId");
      t.uuid("gatewayPoolId");
      t.foreign("gatewayPoolId").references("id").inTable(TableName.GatewayPool).onDelete("SET NULL");
      t.index("gatewayPoolId");
      // No foreign key: state versions reference the project, and the pointer only moves under the row lock.
      t.uuid("currentStateVersionId");
      // The lock. lockId changes on every acquisition, so a late writer holding an old one is refused.
      t.uuid("lockId");
      t.uuid("lockedByRunId");
      t.uuid("lockedByUserId");
      t.string("lockReason", 512);
      t.timestamp("lockedAt", { useTz: true });
      // The engine's own lock (the `http` backend LOCK call), only ever set while a run holds the lock above.
      t.jsonb("engineLock");
      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.IacProjectSettings);
  }

  if (!(await knex.schema.hasTable(TableName.IacVcsConnection))) {
    await knex.schema.createTable(TableName.IacVcsConnection, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.string("projectId").notNullable().unique();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.string("provider", 32).notNullable();
      t.uuid("appConnectionId").notNullable();
      t.foreign("appConnectionId").references("id").inTable(TableName.AppConnection).onDelete("CASCADE");
      t.index("appConnectionId");
      t.string("repository", 512).notNullable();
      t.string("branch", 255).notNullable();
      t.specificType("triggerPaths", "text[]").notNullable();
      t.boolean("speculativePlansEnabled").notNullable().defaultTo(true);
      t.boolean("postPlanComments").notNullable().defaultTo(true);
      t.timestamps(true, true, true);
    });
    await knex.raw(`CREATE INDEX "iac_vcs_connections_repository_lower_index" ON ?? (lower("repository"))`, [
      TableName.IacVcsConnection
    ]);
    await createOnUpdateTrigger(knex, TableName.IacVcsConnection);
  }

  if (!(await knex.schema.hasTable(TableName.IacVariable))) {
    await knex.schema.createTable(TableName.IacVariable, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.string("projectId").notNullable();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.string("key", 255).notNullable();
      t.string("category", 32).notNullable();
      t.binary("encryptedValue").notNullable();
      t.boolean("isSensitive").notNullable().defaultTo(false);
      t.boolean("isHcl").notNullable().defaultTo(false);
      t.string("description", 512).notNullable().defaultTo("");
      t.timestamps(true, true, true);
      t.unique(["projectId", "category", "key"]);
    });
    await createOnUpdateTrigger(knex, TableName.IacVariable);
  }

  if (!(await knex.schema.hasTable(TableName.IacRun))) {
    await knex.schema.createTable(TableName.IacRun, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.string("projectId").notNullable();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.index(["projectId", "createdAt"]);
      t.string("status", 32).notNullable();
      t.string("kind", 32).notNullable();
      t.string("trigger", 32).notNullable();
      t.string("message", 512).notNullable().defaultTo("");
      t.string("branch", 255).notNullable().defaultTo("");
      t.string("commitSha", 64).notNullable().defaultTo("");
      t.string("repository", 255);
      t.string("vcsProvider", 32);
      t.integer("pullRequestNumber");
      t.uuid("createdByUserId");
      t.foreign("createdByUserId").references("id").inTable(TableName.Users).onDelete("SET NULL");
      t.index("createdByUserId");
      t.uuid("confirmedByUserId");
      t.foreign("confirmedByUserId").references("id").inTable(TableName.Users).onDelete("SET NULL");
      t.index("confirmedByUserId");
      t.boolean("autoApply").notNullable().defaultTo(false);
      // What the run was configured with when it was queued, so later settings changes don't rewrite history.
      t.string("engine", 32).notNullable();
      t.string("engineVersion", 32).notNullable();
      t.string("customImage", 512);
      t.text("customCommand");
      t.string("workingDirectory", 512).notNullable().defaultTo("");
      // The state the plan was computed against. An apply is refused when the project's state has moved on.
      t.uuid("baseStateVersionId");
      t.integer("resourcesToAdd");
      t.integer("resourcesToChange");
      t.integer("resourcesToDestroy");
      t.binary("encryptedPlanFile");
      t.binary("encryptedPlanReview");
      t.text("errorMessage");
      t.timestamp("startedAt", { useTz: true });
      t.timestamp("finishedAt", { useTz: true });
      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.IacRun);
  }

  if (!(await knex.schema.hasTable(TableName.IacStateVersion))) {
    await knex.schema.createTable(TableName.IacStateVersion, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.string("projectId").notNullable();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      // Per project, gapless, assigned under the settings row lock.
      t.integer("version").notNullable();
      t.unique(["projectId", "version"]);
      t.uuid("runId");
      t.foreign("runId").references("id").inTable(TableName.IacRun).onDelete("SET NULL");
      t.index("runId");
      t.uuid("createdByUserId");
      t.foreign("createdByUserId").references("id").inTable(TableName.Users).onDelete("SET NULL");
      t.index("createdByUserId");
      t.binary("encryptedState").notNullable();
      t.binary("encryptedSummary").notNullable();
      t.string("checksum", 64).notNullable();
      t.string("lineage", 64).notNullable().defaultTo("");
      t.integer("resourceCount").notNullable().defaultTo(0);
      t.integer("sizeBytes").notNullable().defaultTo(0);
      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.IacStateVersion);
  }

  if (!(await knex.schema.hasTable(TableName.IacRunJob))) {
    await knex.schema.createTable(TableName.IacRunJob, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("runId").notNullable();
      t.foreign("runId").references("id").inTable(TableName.IacRun).onDelete("CASCADE");
      t.index("runId");
      t.string("projectId").notNullable();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.index(["projectId", "status"]);
      t.string("type", 16).notNullable();
      t.string("status", 16).notNullable();
      t.index(["status", "createdAt"]);
      // Speculative jobs never take the project lock, so the claim query needs it without loading the run.
      t.boolean("isSpeculative").notNullable().defaultTo(false);
      t.uuid("gatewayId");
      t.foreign("gatewayId").references("id").inTable(TableName.GatewayV2).onDelete("SET NULL");
      t.index("gatewayId");
      t.string("tokenHash", 64);
      t.index("tokenHash");
      t.timestamp("claimedAt", { useTz: true });
      t.timestamp("leaseExpiresAt", { useTz: true });
      t.timestamp("cancelRequestedAt", { useTz: true });
      t.timestamp("finishedAt", { useTz: true });
      t.integer("exitCode");
      t.text("errorMessage");
      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.IacRunJob);
  }

  if (!(await knex.schema.hasTable(TableName.IacRunLog))) {
    await knex.schema.createTable(TableName.IacRunLog, (t) => {
      t.bigIncrements("id");
      t.uuid("jobId").notNullable();
      t.foreign("jobId").references("id").inTable(TableName.IacRunJob).onDelete("CASCADE");
      t.index(["jobId", "id"]);
      t.binary("encryptedChunk").notNullable();
      t.timestamp("createdAt", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const table of TABLES) {
    // eslint-disable-next-line no-await-in-loop
    if (table !== TableName.IacRunLog) await dropOnUpdateTrigger(knex, table);
    // eslint-disable-next-line no-await-in-loop
    await knex.schema.dropTableIfExists(table);
  }
}
