import { IacStateDocument } from "./iac-state-document";

const state = (instance: Record<string, unknown>) =>
  IacStateDocument.parse(
    Buffer.from(
      JSON.stringify({
        version: 4,
        resources: [
          {
            mode: "managed",
            type: "random_password",
            name: "db",
            provider: 'provider["registry.opentofu.org/hashicorp/random"]',
            instances: [instance]
          }
        ]
      })
    )
  );

describe("IacStateDocument", () => {
  test("should leave out an id the provider marked sensitive", () => {
    const [resource] = state({
      attributes: { id: "s3cr3t-id" },
      sensitive_attributes: [[{ type: "get_attr", value: "id" }]]
    }).listResources();

    expect(resource.attributes).toEqual({});
  });

  test("should keep an id when only other attributes are sensitive", () => {
    const [resource] = state({
      attributes: { id: "none", result: "s3cr3t" },
      sensitive_attributes: [[{ type: "get_attr", value: "result" }]]
    }).listResources();

    expect(resource.attributes).toEqual({ id: "none" });
  });

  const importable = (overrides: Record<string, unknown>) =>
    IacStateDocument.parse(
      Buffer.from(
        JSON.stringify({
          version: 4,
          serial: 1,
          lineage: "5d0bb1a4-6a0c-4c1b-9d4e-2f1f3c7c9a10",
          resources: [],
          outputs: {},
          ...overrides
        })
      )
    );

  test("should accept a complete state for import", () => {
    expect(() => importable({}).assertImportable()).not.toThrow();
  });

  test.each([
    ["an older format version", { version: 3 }],
    ["no serial", { serial: undefined }],
    ["a lineage longer than its column", { lineage: "a".repeat(65) }],
    ["a lineage with control characters", { lineage: "abc\u001b[2K" }],
    ["a resource that is not an object", { resources: [null] }],
    ["instances that are not a list", { resources: [{ mode: "managed", type: "t", name: "n", instances: "abc" }] }],
    ["an output that is not an object", { outputs: { url: null } }]
  ])("should refuse importing a state with %s", (_name, overrides) => {
    expect(() => importable(overrides).assertImportable()).toThrow();
  });

  test("should summarize whatever it accepted for import", () => {
    const document = importable({
      resources: [{ mode: "managed", type: "t", name: "n", instances: [{ attributes: null }] }],
      outputs: { url: { value: { a: 1 } } }
    });

    document.assertImportable();

    expect(document.listResources()).toHaveLength(1);
    expect(document.listOutputs()).toEqual([{ name: "url", type: "string", value: '{"a":1}', sensitive: false }]);
  });
});
