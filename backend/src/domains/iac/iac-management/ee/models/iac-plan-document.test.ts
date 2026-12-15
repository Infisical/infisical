import { IAC_REDACTED_VALUE, IacPlanDocument } from "./iac-plan-document";
import {
  IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES,
  IAC_PLAN_REVIEW_VALUE_BUDGET_CHARS,
  IacPlanReview
} from "./iac-plan-review";
import { IAC_STATE_MAX_RESOURCES } from "./iac-state-document";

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
    }).review([]).resourceChanges;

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
    }).review([]).resourceChanges;

    expect(resource.change.before).toBeNull();
    expect(resource.change.after).toBe(IAC_REDACTED_VALUE);
  });

  test("should leave out the prior state, variables and configuration a plan document carries", () => {
    const changes = plan({
      variables: { db_password: { value: "from-variables" } },
      prior_state: { values: { root_module: { resources: [{ values: { password: "from-state" } }] } } },
      configuration: { provider_config: { aws: { expressions: { secret_key: { constant_value: "from-config" } } } } },
      resource_changes: [{ address: "null_resource.a", change: { actions: ["create"], before: null, after: {} } }]
    }).review([]).resourceChanges;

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
    }).review([]).outputChanges;

    expect(outputs.map((output) => output.name)).toEqual(["url", "token"]);
    expect(outputs[0]).toMatchObject({ before: "http://old", after: "http://new", sensitive: false });
    expect(outputs[1]).toMatchObject({ after: IAC_REDACTED_VALUE, sensitive: true });
    expect(JSON.stringify(outputs)).not.toContain("s3cr3t");
  });

  test("should mask a sensitive variable's value the engine did not mark, and keep the counts", () => {
    const document = plan({
      resource_changes: [
        {
          address: "null_resource.conn",
          change: {
            actions: ["create"],
            before: null,
            after: { triggers: { conn: "postgres://app:hunter2-canary@db" } }
          }
        }
      ],
      output_changes: { conn: { actions: ["create"], before: null, after: "hunter2-canary" } }
    });

    const review = IacPlanReview.parse(document.review(["hunter2-canary"]).serialize());

    expect(JSON.stringify(review.resourceChanges)).not.toContain("hunter2-canary");
    expect(JSON.stringify(review.resourceChanges)).toContain(`postgres://app:${IAC_REDACTED_VALUE}@db`);
    expect(review.outputChanges[0].after).toBe(IAC_REDACTED_VALUE);
    expect(review.changes).toEqual({ add: 1, change: 0, destroy: 0 });
    expect(review.needsApply).toBe(true);
  });

  test("should list changes without values once their values pass the review's budget", () => {
    const large = "v".repeat(1024 * 1024);
    const review = plan({
      resource_changes: Array.from({ length: 6 }, (_, index) => ({
        address: `null_resource.r${index}`,
        change: { actions: ["create"], before: null, after: { value: large } }
      }))
    }).review([]);

    expect(review.resourceChanges).toHaveLength(6);
    expect(review.resourceChanges.slice(0, 3).every((change) => change.values_omitted === undefined)).toBe(true);
    expect(review.resourceChanges[5]).toMatchObject({
      values_omitted: true,
      change: { actions: ["create"], after: null }
    });
    expect(review.serialize().length).toBeLessThan(IAC_PLAN_REVIEW_VALUE_BUDGET_CHARS + 64 * 1024);
  });

  test("should list at most the review's limit of changes, and count them all", () => {
    const review = plan({
      resource_changes: Array.from({ length: IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES + 10 }, (_, index) => ({
        address: `null_resource.r${index}`,
        change: { actions: ["create"], before: null, after: { name: `resource-${index}-${"x".repeat(32)}` } }
      }))
    }).review([]);

    expect(review.resourceChanges).toHaveLength(IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES);
    expect(review.changes.add).toBe(IAC_PLAN_REVIEW_MAX_RESOURCE_CHANGES + 10);
  });

  const managed = (count: number, actions: string[], extra: Record<string, unknown> = {}) =>
    Array.from({ length: count }, (_, index) => ({
      address: `null_resource.r${index}`,
      mode: "managed",
      ...extra,
      change: { actions, before: null, after: null }
    }));

  test("should refuse a plan that would leave more resources than a project can hold", () => {
    const document = plan({ resource_changes: managed(IAC_STATE_MAX_RESOURCES + 1, ["no-op"]) });

    expect(() => document.assertWithinStateLimit()).toThrow(
      /leave 20,001 resources in the project's state, more than the 20,000 a project can hold/
    );
  });

  test("should not count what a plan deletes, forgets, reads or has deposed toward the limit", () => {
    const document = plan({
      resource_changes: [
        ...managed(IAC_STATE_MAX_RESOURCES - 1, ["create"]),
        ...managed(1, ["delete", "create"]),
        ...managed(5, ["delete"]),
        ...managed(5, ["forget"]),
        ...managed(5, ["delete"], { deposed: "00000001" }),
        ...managed(5, ["read"], { mode: "data" })
      ]
    });

    expect(() => document.assertWithinStateLimit()).not.toThrow();
  });

  test("should refuse a plan far denser in objects than an engine writes, before parsing it", () => {
    const raw = Buffer.from(`{"resource_changes":[{"change":{"before":[${Array(200_000).fill("{}").join(",")}]}}]}`);

    expect(() => IacPlanDocument.parse(raw)).toThrow(/far more objects and arrays/);
  });
});
