import { Knex } from "knex";

import { TableName } from "@app/db/schemas";

// Alerts of `resourceType` in the project whose condition lists `id` in `field` and no other resource that still
// exists in `liveTable`. IDs of resources deleted earlier stay in the list and don't count, so the alert goes with its
// last live resource; an empty list would widen it to the whole project instead. Stored IDs are not normalized, so
// they are compared lowercased. Locks the rows so a concurrent edit commits first and its condition is what decides.
export const findAlertIdsTargetingOnlyForUpdate = async (
  tx: Knex,
  {
    resourceType,
    projectId,
    field,
    liveTable,
    id
  }: { resourceType: string; projectId: string; field: string; liveTable: TableName; id: string }
): Promise<string[]> =>
  (await tx(TableName.Alert)
    .where({ resourceType, projectId })
    .whereRaw(
      `CASE WHEN jsonb_typeof("condition"->'${field}') = 'array'
            THEN EXISTS (
                SELECT 1 FROM jsonb_array_elements_text("condition"->'${field}') AS app(id)
                WHERE lower(app.id) = ?
              )
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements_text("condition"->'${field}') AS app(id)
                JOIN ${liveTable} AS live ON live."projectId" = ? AND live.id::text = lower(app.id)
                WHERE lower(app.id) IS DISTINCT FROM ?
              )
            ELSE false END`,
      [id.toLowerCase(), projectId, id.toLowerCase()]
    )
    .forUpdate()
    .pluck("id")) as string[];
