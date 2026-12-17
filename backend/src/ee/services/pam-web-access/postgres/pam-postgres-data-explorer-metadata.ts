export const getSchemasQuery = () => ({
  text: `
    SELECT nspname AS name
    FROM pg_namespace
    WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND nspname NOT LIKE 'pg_temp_%'
      AND nspname NOT LIKE 'pg_toast_temp_%'
    ORDER BY nspname
  `,
  values: [] as string[]
});

export const getTablesQuery = (schema: string) => ({
  text: `
    SELECT
      c.relname AS name,
      CASE c.relkind
        WHEN 'r' THEN 'table'
        WHEN 'v' THEN 'view'
        WHEN 'm' THEN 'materialized_view'
        WHEN 'f' THEN 'foreign_table'
        WHEN 'p' THEN 'partitioned_table'
        ELSE 'other'
      END AS "tableType"
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1
      AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
    ORDER BY c.relname
  `,
  values: [schema]
});

const AI_EXCLUDED_SCHEMAS = `('pg_catalog', 'information_schema', 'pg_toast', 'crdb_internal', 'pg_extension')`;

export const getTableListQuery = (schema: string, limit: number) => ({
  text: `
    SELECT table_schema AS "schemaName", table_name AS "tableName"
    FROM information_schema.tables
    WHERE table_schema NOT IN ${AI_EXCLUDED_SCHEMAS}
      AND table_schema NOT LIKE 'pg_temp_%'
      AND table_schema NOT LIKE 'pg_toast_temp_%'
    ORDER BY table_schema <> $1, table_schema, table_name
    LIMIT $2
  `,
  values: [schema, limit] as (string | number)[]
});

export const getColumnsForTablesQuery = (tables: { schemaName: string; tableName: string }[], limit: number) => ({
  text: `
    SELECT table_schema AS "schemaName", table_name AS "tableName", column_name AS name, data_type AS type
    FROM information_schema.columns
    WHERE (table_schema, table_name) IN (SELECT unnest($1::text[]), unnest($2::text[]))
    ORDER BY table_schema, table_name, ordinal_position
    LIMIT $3
  `,
  values: [tables.map((t) => t.schemaName), tables.map((t) => t.tableName), limit] as unknown[]
});

export const getTableDetailQuery = (schema: string, table: string) => ({
  text: `
    WITH target AS (
      SELECT c.oid AS table_oid
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2
    ),
    cols AS (
      SELECT json_agg(
        json_build_object(
          'name', a.attname,
          'type', CASE WHEN a.attndims > 0 OR t.typelem != 0 AND t.typlen = -1
                       THEN (SELECT bt.typname FROM pg_type bt WHERE bt.oid = t.typelem) || '[]'
                       ELSE t.typname END,
          'nullable', NOT a.attnotnull,
          'identityGeneration', CASE a.attidentity
            WHEN 'a' THEN 'ALWAYS'
            WHEN 'd' THEN 'BY DEFAULT'
            ELSE null END
        ) ORDER BY a.attnum
      ) AS data
      FROM pg_attribute a
      JOIN target ON a.attrelid = target.table_oid
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attnum > 0 AND NOT a.attisdropped
    ),
    pks AS (
      SELECT json_agg(a.attname ORDER BY arr.pos) AS data
      FROM pg_constraint con
      JOIN target ON con.conrelid = target.table_oid
      CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS arr(attnum, pos)
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = arr.attnum
      WHERE con.contype = 'p'
    ),
    fks AS (
      SELECT json_agg(
        json_build_object(
          'constraintName', con.conname,
          'columns', (
            SELECT json_agg(a.attname ORDER BY arr.pos)
            FROM unnest(con.conkey) WITH ORDINALITY AS arr(attnum, pos)
            JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = arr.attnum
          ),
          'targetSchema', tn.nspname,
          'targetTable', tc.relname,
          'targetColumns', (
            SELECT json_agg(a.attname ORDER BY arr.pos)
            FROM unnest(con.confkey) WITH ORDINALITY AS arr(attnum, pos)
            JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = arr.attnum
          )
        )
      ) AS data
      FROM pg_constraint con
      JOIN target ON con.conrelid = target.table_oid
      JOIN pg_class tc ON tc.oid = con.confrelid
      JOIN pg_namespace tn ON tn.oid = tc.relnamespace
      WHERE con.contype = 'f'
    )
    SELECT json_build_object(
      'columns', COALESCE(cols.data, '[]'::json),
      'primaryKeys', COALESCE(pks.data, '[]'::json),
      'foreignKeys', COALESCE(fks.data, '[]'::json)
    ) AS result
    FROM cols, pks, fks
  `,
  values: [schema, table]
});
