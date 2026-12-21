export const getSchemasQuery = () => ({
  sql: `
    SELECT SCHEMA_NAME AS name
    FROM information_schema.SCHEMATA
    WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
    ORDER BY SCHEMA_NAME
  `,
  values: [] as string[]
});

export const getTablesQuery = (schema: string) => ({
  sql: `
    SELECT
      TABLE_NAME AS name,
      CASE TABLE_TYPE
        WHEN 'BASE TABLE' THEN 'table'
        WHEN 'VIEW' THEN 'view'
        WHEN 'SYSTEM VIEW' THEN 'view'
        ELSE 'other'
      END AS tableType
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = ?
    ORDER BY TABLE_NAME
  `,
  values: [schema]
});

export const getTableListQuery = (schema: string, limit: number) => ({
  sql: `
    SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
    ORDER BY TABLE_SCHEMA <> ?, TABLE_SCHEMA, TABLE_NAME
    LIMIT ${Math.trunc(limit)}
  `,
  values: [schema]
});

export const getColumnsForTablesQuery = (tables: { schemaName: string; tableName: string }[], limit: number) => ({
  sql: `
    SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName, COLUMN_NAME AS name, COLUMN_TYPE AS type
    FROM information_schema.COLUMNS
    WHERE (TABLE_SCHEMA, TABLE_NAME) IN (${tables.map(() => "(?, ?)").join(", ")})
    ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION
    LIMIT ${Math.trunc(limit)}
  `,
  values: tables.flatMap((t) => [t.schemaName, t.tableName])
});

export const getTableDetailQuery = (schema: string, table: string) => ({
  sql: `
    SELECT JSON_OBJECT(
      'columns', COALESCE((
        SELECT JSON_ARRAYAGG(
          JSON_OBJECT(
            'name', sub.COLUMN_NAME,
            'type', sub.COLUMN_TYPE,
            'nullable', CAST(IF(sub.IS_NULLABLE = 'YES', TRUE, FALSE) AS JSON),
            'identityGeneration', CASE
              WHEN sub.EXTRA LIKE '%auto_increment%' THEN 'AUTO_INCREMENT'
              ELSE NULL
            END
          )
        )
        FROM (
          SELECT c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.EXTRA
          FROM information_schema.COLUMNS c
          WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
          ORDER BY c.ORDINAL_POSITION
        ) sub
      ), JSON_ARRAY()),
      'primaryKeys', COALESCE((
        SELECT JSON_ARRAYAGG(sub.COLUMN_NAME)
        FROM (
          SELECT kcu.COLUMN_NAME
          FROM information_schema.KEY_COLUMN_USAGE kcu
          JOIN information_schema.TABLE_CONSTRAINTS tc
            ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
            AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
            AND tc.TABLE_NAME = kcu.TABLE_NAME
          WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = ?
            AND tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
          ORDER BY kcu.ORDINAL_POSITION
        ) sub
      ), JSON_ARRAY()),
      'foreignKeys', COALESCE((
        SELECT JSON_ARRAYAGG(
          JSON_OBJECT(
            'constraintName', fk_info.CONSTRAINT_NAME,
            'columns', fk_info.fk_columns,
            'targetSchema', fk_info.REFERENCED_TABLE_SCHEMA,
            'targetTable', fk_info.REFERENCED_TABLE_NAME,
            'targetColumns', fk_info.ref_columns
          )
        )
        FROM (
          SELECT
            kcu.CONSTRAINT_NAME,
            kcu.REFERENCED_TABLE_SCHEMA,
            kcu.REFERENCED_TABLE_NAME,
            JSON_ARRAYAGG(kcu.COLUMN_NAME) AS fk_columns,
            JSON_ARRAYAGG(kcu.REFERENCED_COLUMN_NAME) AS ref_columns
          FROM information_schema.KEY_COLUMN_USAGE kcu
          JOIN information_schema.TABLE_CONSTRAINTS tc
            ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
            AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
            AND tc.TABLE_NAME = kcu.TABLE_NAME
          WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = ?
            AND tc.CONSTRAINT_TYPE = 'FOREIGN KEY'
          GROUP BY kcu.CONSTRAINT_NAME, kcu.REFERENCED_TABLE_SCHEMA, kcu.REFERENCED_TABLE_NAME
        ) fk_info
      ), JSON_ARRAY())
    ) AS result
  `,
  values: [schema, table, schema, table, schema, table]
});
