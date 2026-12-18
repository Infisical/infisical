import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

const RESOURCE_BOUND_UNIQUE_INDEX = "alert_unique_scope_resource_event_bound";
const SINGLE_PER_EVENT_UNIQUE_INDEX = "alert_unique_single_per_event";

const UNIQUE_COLUMNS = `("orgId", (COALESCE("projectId", '')), "resourceType", (COALESCE("resourceId", '')), "eventType")`;

// Must match the alert providers that set supportsMultipleAlertsPerEvent.
const MULTIPLE_ALERTS_PER_EVENT_RESOURCE_TYPES = ["cert-manager.application"];

export async function up(knex: Knex): Promise<void> {
  const resourceTypes = MULTIPLE_ALERTS_PER_EVENT_RESOURCE_TYPES.map((resourceType) => `'${resourceType}'`).join(", ");

  await withMigrationConnection(knex, async (raw) => {
    await createIndexConcurrently(
      raw,
      SINGLE_PER_EVENT_UNIQUE_INDEX,
      `ON "${TableName.Alert}" ${UNIQUE_COLUMNS} WHERE "resourceId" IS NOT NULL AND "resourceType" NOT IN (${resourceTypes})`,
      { unique: true }
    );
    await raw(`DROP INDEX CONCURRENTLY IF EXISTS "${RESOURCE_BOUND_UNIQUE_INDEX}"`);
  });
}

// Fails once a resource has two alerts of the same event, since the old index forbids them.
export async function down(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await createIndexConcurrently(
      raw,
      RESOURCE_BOUND_UNIQUE_INDEX,
      `ON "${TableName.Alert}" ${UNIQUE_COLUMNS} WHERE "resourceId" IS NOT NULL`,
      { unique: true }
    );
    await raw(`DROP INDEX CONCURRENTLY IF EXISTS "${SINGLE_PER_EVENT_UNIQUE_INDEX}"`);
  });
}

const config = { transaction: false };
export { config };
