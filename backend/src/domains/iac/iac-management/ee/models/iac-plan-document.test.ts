import { IAC_REDACTED_VALUE, IacPlanDocument } from "./iac-plan-document";

const plan = (document: unknown) => IacPlanDocument.parse(Buffer.from(JSON.stringify(document)));

describe("IacPlanDocument", () => {
  test("should count a replacement as one resource added and one destroyed", () => {
    const { changes } = plan({
      resource_changes: [
        { change: { actions: ["delete", "create"] } },
        { change: { actions: ["update"] } },
        { change: { actions: ["no-op"] } }
      ]
    });

    expect(changes).toEqual({ add: 1, change: 1, destroy: 1 });
  });

  test("should need an apply when only an output changes or a resource moves", () => {
    const unchanged = { change: { actions: ["no-op"] } };

    expect(plan({ resource_changes: [unchanged], output_changes: { url: { actions: ["no-op"] } } }).needsApply).toBe(
      false
    );
    expect(plan({ resource_changes: [unchanged], output_changes: { url: { actions: ["update"] } } }).needsApply).toBe(
      true
    );
    expect(plan({ resource_changes: [{ ...unchanged, previous_address: "null_resource.old" }] }).needsApply).toBe(true);
    expect(plan({ resource_changes: [{ change: { actions: ["create"] } }] }).needsApply).toBe(true);
  });

  test("should need an apply when a resource is only imported into or forgotten from state", () => {
    const imported = { change: { actions: ["no-op"], importing: { id: "bucket-1" } } };
    const forgotten = { change: { actions: ["forget"] } };

    expect(plan({ resource_changes: [imported] }).needsApply).toBe(true);
    expect(plan({ resource_changes: [forgotten] }).needsApply).toBe(true);
    expect(plan({ resource_changes: [imported] }).changes).toEqual({ add: 0, change: 0, destroy: 0 });
  });

  test("should replace values the engine marked sensitive, at any depth, and keep the rest", () => {
    const [resource] = plan({
      resource_changes: [
        {
          address: "aws_db_instance.main",
          type: "aws_db_instance",
          provider_name: "registry.opentofu.org/hashicorp/aws",
          change: {
            actions: ["update"],
            before: { name: "main", password: "old-password", tags: [{ key: "team", value: "old-token" }] },
            after: { name: "main", password: "new-password", tags: [{ key: "team", value: "new-token" }] },
            before_sensitive: { password: true, tags: [{ value: true }] },
            after_sensitive: { password: true, tags: [{ value: true }] }
          }
        }
      ]
    }).reviewableChanges;

    expect(resource.change.before).toEqual({
      name: "main",
      password: IAC_REDACTED_VALUE,
      tags: [{ key: "team", value: IAC_REDACTED_VALUE }]
    });
    expect(resource.change.after).toEqual({
      name: "main",
      password: IAC_REDACTED_VALUE,
      tags: [{ key: "team", value: IAC_REDACTED_VALUE }]
    });
    expect(JSON.stringify(resource)).not.toMatch(/old-password|new-password|old-token|new-token/);
  });

  test("should replace a whole value when the engine marked all of it sensitive", () => {
    const [resource] = plan({
      resource_changes: [
        { change: { actions: ["create"], before: null, after: { secret: "s3cr3t" }, after_sensitive: true } }
      ]
    }).reviewableChanges;

    expect(resource.change.before).toBeNull();
    expect(resource.change.after).toBe(IAC_REDACTED_VALUE);
  });

  test("should leave out the prior state, variables and configuration a plan document carries", () => {
    const changes = plan({
      variables: { db_password: { value: "from-variables" } },
      prior_state: { values: { root_module: { resources: [{ values: { password: "from-state" } }] } } },
      configuration: { provider_config: { aws: { expressions: { secret_key: { constant_value: "from-config" } } } } },
      resource_changes: [{ address: "null_resource.a", change: { actions: ["create"], before: null, after: {} } }]
    }).reviewableChanges;

    expect(changes).toHaveLength(1);
    expect(JSON.stringify(changes)).not.toMatch(/from-variables|from-state|from-config/);
  });

  test("should list changed outputs with sensitive values replaced and leave unchanged ones out", () => {
    const outputs = plan({
      output_changes: {
        url: { actions: ["update"], before: "http://old", after: "http://new" },
        token: { actions: ["create"], before: null, after: "s3cr3t", after_sensitive: true },
        same: { actions: ["no-op"], before: "x", after: "x" }
      }
    }).reviewableOutputChanges;

    expect(outputs.map((output) => output.name)).toEqual(["url", "token"]);
    expect(outputs[0]).toMatchObject({ before: "http://old", after: "http://new", sensitive: false });
    expect(outputs[1]).toMatchObject({ after: IAC_REDACTED_VALUE, sensitive: true });
    expect(JSON.stringify(outputs)).not.toContain("s3cr3t");
  });

  test("should report the address a resource moved from", () => {
    const [resource] = plan({
      resource_changes: [
        { address: "null_resource.new", previous_address: "null_resource.old", change: { actions: ["no-op"] } }
      ]
    }).reviewableChanges;

    expect(resource.previous_address).toBe("null_resource.old");
  });

  test("should refuse a body that is not a JSON object", () => {
    expect(() => IacPlanDocument.parse(Buffer.from("not json"))).toThrow("not valid JSON");
    expect(() => IacPlanDocument.parse(Buffer.from("[]"))).toThrow("not a plan document");
  });
});
