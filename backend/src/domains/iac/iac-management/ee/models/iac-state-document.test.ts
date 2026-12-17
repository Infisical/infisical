import { IAC_STATE_MAX_RESOURCES, IacStateDocument } from "./iac-state-document";
import {
  IAC_STATE_SUMMARY_MAX_FIELD_CHARS,
  IAC_STATE_SUMMARY_MAX_OUTPUT_CHARS,
  IAC_STATE_SUMMARY_MAX_RESOURCES,
  IAC_STATE_SUMMARY_RESOURCE_BUDGET_CHARS,
  IacStateSummary
} from "./iac-state-summary";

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
    })
      .summarize([])
      .listResources([]);

    expect(resource.attributes).toEqual({});
  });

  test("should keep an id when only other attributes are sensitive", () => {
    const [resource] = state({
      attributes: { id: "none", result: "s3cr3t" },
      sensitive_attributes: [[{ type: "get_attr", value: "result" }]]
    })
      .summarize([])
      .listResources([]);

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

    const summary = document.summarize([]);
    expect(summary.listResources([])).toHaveLength(1);
    expect(summary.listOutputs([])).toEqual([{ name: "url", type: "string", value: '{"a":1}', sensitive: false }]);
  });

  test("should refuse a state far denser in objects than an engine writes, before parsing it", () => {
    const instances = Array(200_000).fill("{}").join(",");
    const raw = Buffer.from(
      `{"version":4,"resources":[{"mode":"managed","type":"t","name":"n","instances":[${instances}]}]}`
    );

    expect(() => IacStateDocument.parse(raw)).toThrow(/far more objects and arrays/);
  });

  test("should list at most the summary's limit of resources, and count them all", () => {
    const instances = Array.from({ length: IAC_STATE_SUMMARY_MAX_RESOURCES + 5 }, (_, index) => ({
      index_key: index,
      attributes: { id: `bucket-${index}-${"x".repeat(64)}` }
    }));
    const stored = IacStateDocument.readForStorage(
      Buffer.from(JSON.stringify({ version: 4, resources: [{ mode: "managed", type: "t", name: "n", instances }] })),
      { importing: false, secrets: [] }
    );

    expect(stored.resourceCount).toBe(IAC_STATE_SUMMARY_MAX_RESOURCES + 5);
    expect(stored.summary.listResources([])).toHaveLength(IAC_STATE_SUMMARY_MAX_RESOURCES);
  });

  test("should refuse importing more resources than a project can hold, and keep the same state from an apply", () => {
    // Setup
    const instances = Array.from({ length: IAC_STATE_MAX_RESOURCES + 1 }, (_, index) => ({
      index_key: index,
      attributes: { id: `bucket-${index}-${"x".repeat(32)}` }
    }));
    const raw = Buffer.from(
      JSON.stringify({
        version: 4,
        serial: 1,
        lineage: "5d0bb1a4-6a0c-4c1b-9d4e-2f1f3c7c9a10",
        resources: [{ mode: "managed", type: "t", name: "n", instances }]
      })
    );

    // Action
    const imported = () => IacStateDocument.readForStorage(raw, { importing: true, secrets: [] });

    // Assert
    expect(imported).toThrow(/20,001 resources, more than the 20,000 a project can hold/);
    expect(IacStateDocument.readForStorage(raw, { importing: false, secrets: [] }).resourceCount).toBe(
      IAC_STATE_MAX_RESOURCES + 1
    );
  });

  test("should cut a long name and hide a long id in the summary", () => {
    const [resource] = IacStateDocument.parse(
      Buffer.from(
        JSON.stringify({
          version: 4,
          resources: [
            {
              mode: "managed",
              type: "t",
              name: "n".repeat(IAC_STATE_SUMMARY_MAX_FIELD_CHARS + 500),
              instances: [{ attributes: { id: "i".repeat(IAC_STATE_SUMMARY_MAX_FIELD_CHARS + 1) } }]
            }
          ]
        })
      )
    )
      .summarize([])
      .listResources([]);

    expect(resource.name).toBe(`${"n".repeat(IAC_STATE_SUMMARY_MAX_FIELD_CHARS)}...`);
    expect(resource.address.length).toBe(IAC_STATE_SUMMARY_MAX_FIELD_CHARS + 3);
    expect(resource.attributes.id).toMatch(/too large to show/);
  });

  test("should stop listing resources once their text passes the summary's budget, and count them all", () => {
    const instances = Array.from({ length: 3_000 }, (_, index) => ({
      index_key: `${index}-${"k".repeat(2 * IAC_STATE_SUMMARY_MAX_FIELD_CHARS)}`,
      attributes: { id: `${index}-${"i".repeat(IAC_STATE_SUMMARY_MAX_FIELD_CHARS - 8)}` }
    }));
    const stored = IacStateDocument.readForStorage(
      Buffer.from(JSON.stringify({ version: 4, resources: [{ mode: "managed", type: "t", name: "n", instances }] })),
      { importing: false, secrets: [] }
    );

    expect(stored.resourceCount).toBe(3_000);
    expect(stored.summary.listResources([]).length).toBeLessThan(3_000);
    expect(stored.summary.serialize().length).toBeLessThan(IAC_STATE_SUMMARY_RESOURCE_BUDGET_CHARS + 512 * 1024);
  });

  test("should keep no sensitive output value, and show an oversized output as too large instead of cutting it", () => {
    const summary = state({}).summarize([]);
    const withOutputs = IacStateDocument.parse(
      Buffer.from(
        JSON.stringify({
          version: 4,
          outputs: {
            token: { value: "s3cr3t-token", sensitive: true },
            blob: { value: "y".repeat(IAC_STATE_SUMMARY_MAX_OUTPUT_CHARS + 1) }
          }
        })
      )
    ).summarize([]);

    expect(summary.listOutputs([])).toEqual([]);
    expect(withOutputs.serialize().toString()).not.toContain("s3cr3t-token");
    expect(withOutputs.listOutputs([]).find((output) => output.name === "blob")?.value).toMatch(/too large to show/);
  });

  test("should keep only the kind of a sensitive output's type, whose attribute names can be the secret", () => {
    const summary = IacStateDocument.parse(
      Buffer.from(
        JSON.stringify({
          version: 4,
          outputs: {
            keyed: {
              value: { "private-api-token-4829137": "enabled" },
              type: ["object", { "private-api-token-4829137": "string" }],
              sensitive: true
            },
            plain: { value: "x", type: "string", sensitive: true },
            listed: { value: { "tenant-4829-key": "x" }, type: ["object", { "tenant-4829-key": "string" }] }
          }
        })
      )
    ).summarize(["tenant-4829-key"]);

    expect(summary.serialize().toString()).not.toMatch(/private-api-token|tenant-4829-key/);
    expect(summary.listOutputs([]).map(({ name, type }) => ({ name, type }))).toEqual([
      { name: "keyed", type: "object" },
      { name: "plain", type: "string" },
      { name: "listed", type: '["object",{"(sensitive)":"string"}]' }
    ]);
  });

  test("should keep only the kind of a sensitive output's type in a summary stored with the whole type", () => {
    const stored = IacStateSummary.create({
      resources: [],
      outputs: [
        {
          name: "keyed",
          type: '["object",{"private-api-token-4829137":"string"}]',
          value: "(sensitive)",
          sensitive: true
        },
        { name: "listed", type: '["object",{"tenant-4829-key":"string"}]', value: "{}", sensitive: false }
      ]
    });

    expect(IacStateSummary.parse(stored.serialize()).listOutputs(["tenant-4829-key"])).toEqual([
      { name: "keyed", type: "object", value: "(sensitive)", sensitive: true },
      { name: "listed", type: '["object",{"(sensitive)":"string"}]', value: "{}", sensitive: false }
    ]);
  });

  test("should mask a sensitive variable's value in an output when the summary is read", () => {
    const summary = IacStateDocument.parse(
      Buffer.from(JSON.stringify({ version: 4, outputs: { conn: { value: "user=app password=hunter2-canary" } } }))
    ).summarize([]);

    expect(summary.listOutputs(["hunter2-canary"])).toEqual([
      { name: "conn", type: "string", value: "user=app password=(sensitive)", sensitive: false }
    ]);
    expect(IacStateSummary.parse(summary.serialize()).listOutputs([])[0].value).toContain("hunter2-canary");
  });

  test("should mask sensitive variable values in ids, addresses and outputs when the summary is built", () => {
    const secret = 'line one\nwith "quotes"';
    const stored = IacStateDocument.readForStorage(
      Buffer.from(
        JSON.stringify({
          version: 4,
          resources: [
            {
              mode: "managed",
              type: "aws_s3_bucket",
              name: "b",
              instances: [{ index_key: "tenant-4829-key", attributes: { id: "bucket-tenant-4829-key" } }]
            }
          ],
          outputs: { config: { value: { password: secret, pin: 4829137 } } }
        })
      ),
      { importing: false, secrets: [secret, "tenant-4829-key", "4829137"] }
    );

    const serialized = stored.summary.serialize().toString();
    expect(serialized).not.toMatch(/tenant-4829-key|4829137|line one/);
    expect(stored.summary.listResources([])[0]).toMatchObject({
      address: 'aws_s3_bucket.b["(sensitive)"]',
      attributes: { id: "bucket-(sensitive)" }
    });
    expect(JSON.parse(stored.summary.listOutputs([])[0].value)).toEqual({
      password: "(sensitive)",
      pin: "(sensitive)"
    });
  });

  test("should mask a sensitive variable's value with quotes and newlines in an index key and module address", () => {
    const secret = 'pa"ss\\word\nline';
    const { summary } = IacStateDocument.readForStorage(
      Buffer.from(
        JSON.stringify({
          version: 4,
          resources: [
            {
              mode: "managed",
              module: `module.m[${JSON.stringify(secret)}]`,
              type: "aws_s3_bucket",
              name: "b",
              instances: [{ index_key: secret, attributes: { id: "bucket" } }]
            }
          ]
        })
      ),
      { importing: false, secrets: [secret] }
    );

    const [resource] = summary.listResources([]);
    expect(JSON.stringify(resource)).not.toMatch(/pa|word|line/);
    expect(resource.address).toBe('module.m["(sensitive)"].aws_s3_bucket.b["(sensitive)"]');
  });

  test("should mask a sensitive variable's value in a resource id when the summary is read", () => {
    const summary = state({ attributes: { id: "bucket-tenant-4829-key" } }).summarize([]);

    expect(summary.listResources(["tenant-4829-key"])[0].attributes).toEqual({ id: "bucket-(sensitive)" });
  });

  test("should refuse importing a state whose resources are not a list instead of failing to count them", () => {
    const raw = Buffer.from(JSON.stringify({ version: 4, serial: 1, lineage: "l", resources: {} }));

    expect(() => IacStateDocument.readForStorage(raw, { importing: true, secrets: [] })).toThrow(
      /'resources' is missing or malformed/
    );
  });
});
