import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

const STACK_SCOPED_TABLES = [TableName.IacRun, TableName.IacRunJob, TableName.IacStateVersion] as const;

const STACK_COLUMNS = [
  "engine",
  "engineVersion",
  "customImage",
  "customCommand",
  "workingDirectory",
  "autoApply",
  "currentStateVersionId",
  "lockId",
  "lockedByRunId",
  "lockedByUserId",
  "lockReason",
  "lockedAt",
  "engineLock"
] as const;

const DEFAULT_STACK_NAME = "default";
const IAC_PROJECT_TYPE = "infra-management";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.IacStack))) {
    await knex.schema.createTable(TableName.IacStack, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.string("projectId").notNullable();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");
      t.string("name", 64).notNullable();
      t.unique(["projectId", "name"]);
      t.string("description", 512).notNullable().defaultTo("");
      t.string("engine", 32).notNullable();
      t.string("engineVersion", 32).notNullable();
      t.string("customImage", 512);
      t.text("customCommand");
      t.string("workingDirectory", 512).notNullable().defaultTo("");
      t.boolean("autoApply").notNullable().defaultTo(false);
      // Null tracks the branch of the project's repository connection.
      t.string("branch", 255);
      t.specificType("triggerPaths", "text[]").notNullable();
      t.uuid("currentStateVersionId");
      t.uuid("lockId");
      t.uuid("lockedByRunId");
      t.uuid("lockedByUserId");
      t.string("lockReason", 512);
      t.timestamp("lockedAt", { useTz: true });
      t.jsonb("engineLock");
      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.IacStack);
  }

  // Everything a project had becomes its "default" stack, so its state, lock, runs and repository settings carry on
  // unchanged. A project with runs, state or a repository but no saved settings gets one with the defaults it would
  // have read; a project with none of those starts with no stack.
  if (await knex.schema.hasColumn(TableName.IacProjectSettings, "engine")) {
    await knex.raw(
      `
      INSERT INTO ?? ("projectId", "name", "triggerPaths", ${STACK_COLUMNS.map(() => "??").join(", ")})
      SELECT s."projectId", ?, '{}'::text[], ${STACK_COLUMNS.map(() => "s.??").join(", ")}
      FROM ?? s
      ON CONFLICT ("projectId", "name") DO NOTHING
      `,
      [TableName.IacStack, ...STACK_COLUMNS, DEFAULT_STACK_NAME, ...STACK_COLUMNS, TableName.IacProjectSettings]
    );
  }
  await knex.raw(
    `
    INSERT INTO ?? ("projectId", "name", "triggerPaths", "engine", "engineVersion")
    SELECT p."id", ?, '{}'::text[], 'opentofu', '1.10.6'
    FROM ?? p
    WHERE p."type" = ?
      AND (
        EXISTS (SELECT 1 FROM ?? r WHERE r."projectId" = p."id")
        OR EXISTS (SELECT 1 FROM ?? v WHERE v."projectId" = p."id")
        OR EXISTS (SELECT 1 FROM ?? c WHERE c."projectId" = p."id")
      )
    ON CONFLICT ("projectId", "name") DO NOTHING
    `,
    [
      TableName.IacStack,
      DEFAULT_STACK_NAME,
      TableName.Project,
      IAC_PROJECT_TYPE,
      TableName.IacRun,
      TableName.IacStateVersion,
      TableName.IacVcsConnection
    ]
  );

  if (await knex.schema.hasColumn(TableName.IacVcsConnection, "triggerPaths")) {
    await knex.raw(
      `UPDATE ?? st SET "triggerPaths" = c."triggerPaths" FROM ?? c WHERE c."projectId" = st."projectId" AND st."name" = ?`,
      [TableName.IacStack, TableName.IacVcsConnection, DEFAULT_STACK_NAME]
    );
    await knex.schema.alterTable(TableName.IacVcsConnection, (t) => {
      t.dropColumn("triggerPaths");
    });
  }

  for (const table of STACK_SCOPED_TABLES) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await knex.schema.hasColumn(table, "stackId"))) {
      // eslint-disable-next-line no-await-in-loop
      await knex.schema.alterTable(table, (t) => {
        t.uuid("stackId");
      });
      // eslint-disable-next-line no-await-in-loop
      await knex.raw(
        `UPDATE ?? r SET "stackId" = st."id" FROM ?? st WHERE st."projectId" = r."projectId" AND st."name" = ?`,
        [table, TableName.IacStack, DEFAULT_STACK_NAME]
      );
      // eslint-disable-next-line no-await-in-loop
      await knex.schema.alterTable(table, (t) => {
        t.uuid("stackId").notNullable().alter();
        t.foreign("stackId").references("id").inTable(TableName.IacStack).onDelete("CASCADE");
      });
    }
  }

  await knex.schema.alterTable(TableName.IacRun, (t) => {
    t.index(["stackId", "createdAt"]);
  });
  await knex.schema.alterTable(TableName.IacRunJob, (t) => {
    t.index(["stackId", "status"]);
  });
  await knex.schema.alterTable(TableName.IacStateVersion, (t) => {
    t.dropUnique(["projectId", "version"]);
    // The dropped constraint was the only index covering the project foreign key.
    t.index("projectId");
    t.unique(["stackId", "version"]);
  });

  if (!(await knex.schema.hasColumn(TableName.IacVariable, "stackId"))) {
    // Null is a project variable, which every stack of the project inherits.
    await knex.schema.alterTable(TableName.IacVariable, (t) => {
      t.uuid("stackId");
      t.foreign("stackId").references("id").inTable(TableName.IacStack).onDelete("CASCADE");
      t.dropUnique(["projectId", "category", "key"]);
    });
    await knex.raw(
      `CREATE UNIQUE INDEX "iac_variables_project_key_unique" ON ?? ("projectId", "category", "key") WHERE "stackId" IS NULL`,
      [TableName.IacVariable]
    );
    await knex.raw(
      `CREATE UNIQUE INDEX "iac_variables_stack_key_unique" ON ?? ("stackId", "category", "key") WHERE "stackId" IS NOT NULL`,
      [TableName.IacVariable]
    );
    // The partial index above only covers project variables.
    await knex.schema.alterTable(TableName.IacVariable, (t) => {
      t.index("projectId");
    });
  }

  if (await knex.schema.hasColumn(TableName.IacProjectSettings, "engine")) {
    await knex.schema.alterTable(TableName.IacProjectSettings, (t) => {
      t.dropColumns(...STACK_COLUMNS);
    });
  }
}

// Restores the one-project-one-configuration shape from each project's "default" stack. Other stacks, and their
// state, runs and variables, are deleted: the previous version has nowhere to keep them.
export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.IacStack))) return;

  await knex.schema.alterTable(TableName.IacProjectSettings, (t) => {
    t.string("engine", 32);
    t.string("engineVersion", 32);
    t.string("customImage", 512);
    t.text("customCommand");
    t.string("workingDirectory", 512).notNullable().defaultTo("");
    t.boolean("autoApply").notNullable().defaultTo(false);
    t.uuid("currentStateVersionId");
    t.uuid("lockId");
    t.uuid("lockedByRunId");
    t.uuid("lockedByUserId");
    t.string("lockReason", 512);
    t.timestamp("lockedAt", { useTz: true });
    t.jsonb("engineLock");
  });
  // A stack can hold state in a project whose settings were never saved, and its state pointer needs a row to land on.
  await knex.raw(
    `
    INSERT INTO ?? ("projectId", "orgId", "engine", "engineVersion")
    SELECT st."projectId", p."orgId", st."engine", st."engineVersion"
    FROM ?? st
    JOIN ?? p ON p."id" = st."projectId"
    WHERE st."name" = ?
    ON CONFLICT ("projectId") DO NOTHING
    `,
    [TableName.IacProjectSettings, TableName.IacStack, TableName.Project, DEFAULT_STACK_NAME]
  );
  await knex.raw(
    `UPDATE ?? s SET ${STACK_COLUMNS.map(() => `?? = st.??`).join(", ")} FROM ?? st WHERE st."projectId" = s."projectId" AND st."name" = ?`,
    [
      TableName.IacProjectSettings,
      ...STACK_COLUMNS.flatMap((column) => [column, column]),
      TableName.IacStack,
      DEFAULT_STACK_NAME
    ]
  );
  await knex.raw(`UPDATE ?? SET "engine" = 'opentofu', "engineVersion" = '1.10.6' WHERE "engine" IS NULL`, [
    TableName.IacProjectSettings
  ]);
  await knex.schema.alterTable(TableName.IacProjectSettings, (t) => {
    t.string("engine", 32).notNullable().alter();
    t.string("engineVersion", 32).notNullable().alter();
  });

  await knex.schema.alterTable(TableName.IacVcsConnection, (t) => {
    t.specificType("triggerPaths", "text[]").notNullable().defaultTo("{}");
  });
  await knex.raw(
    `UPDATE ?? c SET "triggerPaths" = st."triggerPaths" FROM ?? st WHERE st."projectId" = c."projectId" AND st."name" = ?`,
    [TableName.IacVcsConnection, TableName.IacStack, DEFAULT_STACK_NAME]
  );
  await knex.raw(`ALTER TABLE ?? ALTER COLUMN "triggerPaths" DROP DEFAULT`, [TableName.IacVcsConnection]);
  // The retained state was built from the stack's branch, so the project keeps running that one.
  await knex.raw(
    `UPDATE ?? c SET "branch" = st."branch" FROM ?? st WHERE st."projectId" = c."projectId" AND st."name" = ? AND st."branch" IS NOT NULL`,
    [TableName.IacVcsConnection, TableName.IacStack, DEFAULT_STACK_NAME]
  );

  await knex.raw(`DELETE FROM ?? WHERE "name" <> ?`, [TableName.IacStack, DEFAULT_STACK_NAME]);

  await knex.raw(`DROP INDEX IF EXISTS "iac_variables_project_key_unique"`);
  await knex.raw(`DROP INDEX IF EXISTS "iac_variables_stack_key_unique"`);
  // A project variable and the default stack's variable of the same key cannot both stay; the stack's is the one
  // runs used.
  await knex.raw(
    `DELETE FROM ?? p USING ?? s WHERE p."stackId" IS NULL AND s."stackId" IS NOT NULL AND s."projectId" = p."projectId" AND s."category" = p."category" AND s."key" = p."key"`,
    [TableName.IacVariable, TableName.IacVariable]
  );
  await knex.schema.alterTable(TableName.IacVariable, (t) => {
    t.dropIndex("projectId");
    t.dropColumn("stackId");
    t.unique(["projectId", "category", "key"]);
  });

  await knex.schema.alterTable(TableName.IacStateVersion, (t) => {
    t.dropUnique(["stackId", "version"]);
    t.dropIndex("projectId");
    t.unique(["projectId", "version"]);
  });
  for (const table of STACK_SCOPED_TABLES) {
    // eslint-disable-next-line no-await-in-loop
    await knex.schema.alterTable(table, (t) => {
      t.dropColumn("stackId");
    });
  }

  await dropOnUpdateTrigger(knex, TableName.IacStack);
  await knex.schema.dropTable(TableName.IacStack);
}
