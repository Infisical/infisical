import { TableName } from "@app/db/schemas";

import type { TMetadataMatcher, TMetadataScope } from "../../ce/services/dependencies";

const META = `"${TableName.AuditLog}"."eventMetadata"`;

// Each list of values is bound as one JSON array, so a long list (every certificate sharing a common name, every
// account a PAM folder holds) can't run past Postgres' bind parameter limit.
const IN_JSON_ARRAY = "IN (SELECT jsonb_array_elements_text(?::jsonb))";

const arrayItems = (key: string) =>
  `jsonb_array_elements(CASE WHEN jsonb_typeof(${META}->'${key}') = 'array' THEN ${META}->'${key}' ELSE '[]'::jsonb END)`;

// Keys are code constants (see TMetadataMatcher), so they are inlined; values are always bound.
const compileMatcher = (matcher: TMetadataMatcher): { sql: string; bindings: string[] } => {
  switch (matcher.kind) {
    case "value": {
      const match = `${META}->>'${matcher.key}' ${IN_JSON_ARRAY}`;
      if (!matcher.withoutKeys?.length) return { sql: match, bindings: [JSON.stringify(matcher.values)] };
      const absent = matcher.withoutKeys.map((key) => `NOT jsonb_exists(${META}, '${key}')`);
      return {
        sql: `(${[`jsonb_exists(${META}, '${matcher.key}')`, ...absent, match].join(" AND ")})`,
        bindings: [JSON.stringify(matcher.values)]
      };
    }
    case "list":
      return {
        sql: `jsonb_exists_any(${META}->'${matcher.key}', ARRAY(SELECT jsonb_array_elements_text(?::jsonb)))`,
        bindings: [JSON.stringify(matcher.values)]
      };
    case "objectList":
      return {
        sql: `EXISTS (SELECT 1 FROM ${arrayItems(matcher.key)} AS item WHERE item->>'${matcher.field}' ${IN_JSON_ARRAY})`,
        bindings: [JSON.stringify(matcher.values)]
      };
    case "caseInsensitiveValue":
      return { sql: `lower(${META}->>'${matcher.key}') = ?`, bindings: [matcher.value] };
    case "caseInsensitiveObjectList":
      return {
        sql: `EXISTS (SELECT 1 FROM ${arrayItems(matcher.key)} AS item WHERE lower(item->>'${matcher.field}') = ?)`,
        bindings: [matcher.value]
      };
    case "withoutKeys":
      return {
        sql: `(${matcher.keys.map((key) => `NOT jsonb_exists(${META}, '${key}')`).join(" AND ")})`,
        bindings: []
      };
    default: {
      const unknownMatcher: never = matcher;
      throw new Error(`Unknown metadata matcher ${JSON.stringify(unknownMatcher)}`);
    }
  }
};

// One WHERE condition on audit_logs for a scope: any of its matchers. A scope without matchers matches nothing.
export const compileMetadataScope = (scope: TMetadataScope): { sql: string; bindings: string[] } => {
  if (!scope.anyOf.length) return { sql: "1 = 0", bindings: [] };
  const compiled = scope.anyOf.map(compileMatcher);
  return {
    sql: `(${compiled.map(({ sql }) => sql).join(" OR ")})`,
    bindings: compiled.flatMap(({ bindings }) => bindings)
  };
};
