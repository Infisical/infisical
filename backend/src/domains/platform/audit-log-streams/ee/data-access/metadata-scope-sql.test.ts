import { compileMetadataScope } from "./metadata-scope-sql";

// Each expected condition is the SQL the legacy audit log DAL ran for the same matcher, so a scope reads the rows it
// read before.
describe("compileMetadataScope (Postgres)", () => {
  test("should compile a value matcher to a JSON array membership test", () => {
    // Action
    const compiled = compileMetadataScope({ anyOf: [{ kind: "value", key: "accountId", values: ["a1", "a2"] }] });

    // Assert
    expect(compiled).toEqual({
      sql: `("audit_logs"."eventMetadata"->>'accountId' IN (SELECT jsonb_array_elements_text(?::jsonb)))`,
      bindings: ['["a1","a2"]']
    });
  });

  test("should require the key and the absence of each excluded key on a value matcher with withoutKeys", () => {
    // Action
    const compiled = compileMetadataScope({
      anyOf: [{ kind: "value", key: "folderId", values: ["f1"], withoutKeys: ["accountId"] }]
    });

    // Assert
    expect(compiled).toEqual({
      sql: `((jsonb_exists("audit_logs"."eventMetadata", 'folderId') AND NOT jsonb_exists("audit_logs"."eventMetadata", 'accountId') AND "audit_logs"."eventMetadata"->>'folderId' IN (SELECT jsonb_array_elements_text(?::jsonb))))`,
      bindings: ['["f1"]']
    });
  });

  test("should compile a list matcher to jsonb_exists_any", () => {
    // Action
    const compiled = compileMetadataScope({ anyOf: [{ kind: "list", key: "serialNumbers", values: ["s1"] }] });

    // Assert
    expect(compiled).toEqual({
      sql: `(jsonb_exists_any("audit_logs"."eventMetadata"->'serialNumbers', ARRAY(SELECT jsonb_array_elements_text(?::jsonb))))`,
      bindings: ['["s1"]']
    });
  });

  test("should compile an object list matcher to an EXISTS over the array's items", () => {
    // Action
    const compiled = compileMetadataScope({
      anyOf: [{ kind: "objectList", key: "certificates", field: "id", values: ["c1"] }]
    });

    // Assert
    expect(compiled).toEqual({
      sql: `(EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof("audit_logs"."eventMetadata"->'certificates') = 'array' THEN "audit_logs"."eventMetadata"->'certificates' ELSE '[]'::jsonb END) AS item WHERE item->>'id' IN (SELECT jsonb_array_elements_text(?::jsonb))))`,
      bindings: ['["c1"]']
    });
  });

  test("should compile a case insensitive value matcher to a lower() comparison", () => {
    // Action
    const compiled = compileMetadataScope({
      anyOf: [{ kind: "caseInsensitiveValue", key: "commonName", value: "example.com" }]
    });

    // Assert
    expect(compiled).toEqual({
      sql: `(lower("audit_logs"."eventMetadata"->>'commonName') = ?)`,
      bindings: ["example.com"]
    });
  });

  test("should compile a case insensitive object list matcher to an EXISTS with lower()", () => {
    // Action
    const compiled = compileMetadataScope({
      anyOf: [{ kind: "caseInsensitiveObjectList", key: "certificates", field: "commonName", value: "example.com" }]
    });

    // Assert
    expect(compiled).toEqual({
      sql: `(EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof("audit_logs"."eventMetadata"->'certificates') = 'array' THEN "audit_logs"."eventMetadata"->'certificates' ELSE '[]'::jsonb END) AS item WHERE lower(item->>'commonName') = ?))`,
      bindings: ["example.com"]
    });
  });

  test("should compile a withoutKeys matcher to the absence of every key", () => {
    // Action
    const compiled = compileMetadataScope({ anyOf: [{ kind: "withoutKeys", keys: ["accountId", "folderId"] }] });

    // Assert
    expect(compiled).toEqual({
      sql: `((NOT jsonb_exists("audit_logs"."eventMetadata", 'accountId') AND NOT jsonb_exists("audit_logs"."eventMetadata", 'folderId')))`,
      bindings: []
    });
  });

  test("should join matchers with OR, keeping the bindings in order", () => {
    // Action
    const compiled = compileMetadataScope({
      anyOf: [
        { kind: "value", key: "accountId", values: ["a1"] },
        { kind: "caseInsensitiveValue", key: "commonName", value: "x" }
      ]
    });

    // Assert
    expect(compiled).toEqual({
      sql: `("audit_logs"."eventMetadata"->>'accountId' IN (SELECT jsonb_array_elements_text(?::jsonb)) OR lower("audit_logs"."eventMetadata"->>'commonName') = ?)`,
      bindings: ['["a1"]', "x"]
    });
  });

  test("should match nothing for a scope without matchers", () => {
    // Action
    const compiled = compileMetadataScope({ anyOf: [] });

    // Assert
    expect(compiled).toEqual({ sql: "1 = 0", bindings: [] });
  });
});
