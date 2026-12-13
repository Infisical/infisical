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
  test("should show a resource's id in the summary", () => {
    const [resource] = state({ attributes: { id: "none", result: "s3cr3t" } }).listResources();

    expect(resource).toMatchObject({ address: "random_password.db", attributes: { id: "none" } });
    expect(JSON.stringify(resource)).not.toContain("s3cr3t");
  });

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
});
