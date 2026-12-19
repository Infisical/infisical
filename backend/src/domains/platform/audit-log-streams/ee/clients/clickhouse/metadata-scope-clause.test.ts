import { compileMetadataScope } from "./metadata-scope-clause";

// Each expected clause is the one the legacy ClickHouse audit log DAL ran for the same matcher; only the parameter
// names differ.
describe("compileMetadataScope (ClickHouse)", () => {
  test("should compile a value matcher to an IN over an array parameter", () => {
    // Action
    const compiled = compileMetadataScope({ anyOf: [{ kind: "value", key: "accountId", values: ["a1"] }] }, "s0_");

    // Assert
    expect(compiled).toEqual({
      clause: "(JSONExtractString(eventMetadata, 'accountId') IN ({s0_0:Array(String)}))",
      params: { s0_0: ["a1"] }
    });
  });

  test("should require the key and the absence of each excluded key on a value matcher with withoutKeys", () => {
    // Action
    const compiled = compileMetadataScope(
      { anyOf: [{ kind: "value", key: "folderId", values: ["f1"], withoutKeys: ["accountId"] }] },
      "s0_"
    );

    // Assert
    expect(compiled).toEqual({
      clause:
        "((JSONHas(eventMetadata, 'folderId') AND NOT JSONHas(eventMetadata, 'accountId') AND JSONExtractString(eventMetadata, 'folderId') IN ({s0_0:Array(String)})))",
      params: { s0_0: ["f1"] }
    });
  });

  test("should compile a list matcher to hasAny", () => {
    // Action
    const compiled = compileMetadataScope({ anyOf: [{ kind: "list", key: "serialNumbers", values: ["s1"] }] }, "s0_");

    // Assert
    expect(compiled).toEqual({
      clause: "(hasAny(JSONExtract(eventMetadata, 'serialNumbers', 'Array(String)'), {s0_0:Array(String)}))",
      params: { s0_0: ["s1"] }
    });
  });

  test("should compile an object list matcher to arrayExists", () => {
    // Action
    const compiled = compileMetadataScope(
      { anyOf: [{ kind: "objectList", key: "certificates", field: "id", values: ["c1"] }] },
      "s0_"
    );

    // Assert
    expect(compiled).toEqual({
      clause:
        "(arrayExists(x -> JSONExtractString(x, 'id') IN ({s0_0:Array(String)}), JSONExtractArrayRaw(eventMetadata, 'certificates')))",
      params: { s0_0: ["c1"] }
    });
  });

  test("should compile a case insensitive value matcher to a lowerUTF8 comparison", () => {
    // Action
    const compiled = compileMetadataScope(
      { anyOf: [{ kind: "caseInsensitiveValue", key: "commonName", value: "example.com" }] },
      "s0_"
    );

    // Assert
    expect(compiled).toEqual({
      clause: "(lowerUTF8(JSONExtractString(eventMetadata, 'commonName')) = {s0_0:String})",
      params: { s0_0: "example.com" }
    });
  });

  test("should compile a case insensitive object list matcher to arrayExists with lowerUTF8", () => {
    // Action
    const compiled = compileMetadataScope(
      { anyOf: [{ kind: "caseInsensitiveObjectList", key: "certificates", field: "commonName", value: "x" }] },
      "s0_"
    );

    // Assert
    expect(compiled).toEqual({
      clause:
        "(arrayExists(x -> lowerUTF8(JSONExtractString(x, 'commonName')) = {s0_0:String}, JSONExtractArrayRaw(eventMetadata, 'certificates')))",
      params: { s0_0: "x" }
    });
  });

  test("should compile a withoutKeys matcher to the absence of every key", () => {
    // Action
    const compiled = compileMetadataScope({ anyOf: [{ kind: "withoutKeys", keys: ["accountId", "folderId"] }] }, "s0_");

    // Assert
    expect(compiled).toEqual({
      clause: "((NOT JSONHas(eventMetadata, 'accountId') AND NOT JSONHas(eventMetadata, 'folderId')))",
      params: {}
    });
  });

  test("should join matchers with OR under distinct parameter names", () => {
    // Action
    const compiled = compileMetadataScope(
      {
        anyOf: [
          { kind: "value", key: "accountId", values: ["a1"] },
          { kind: "caseInsensitiveValue", key: "commonName", value: "x" }
        ]
      },
      "s1_"
    );

    // Assert
    expect(compiled).toEqual({
      clause:
        "(JSONExtractString(eventMetadata, 'accountId') IN ({s1_0:Array(String)}) OR lowerUTF8(JSONExtractString(eventMetadata, 'commonName')) = {s1_1:String})",
      params: { s1_0: ["a1"], s1_1: "x" }
    });
  });

  test("should match nothing for a scope without matchers", () => {
    // Action
    const compiled = compileMetadataScope({ anyOf: [] }, "s0_");

    // Assert
    expect(compiled).toEqual({ clause: "1 = 0", params: {} });
  });
});
