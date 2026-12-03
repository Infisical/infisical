import { RESOURCE_LABEL, ResourceType } from "./resource-ref";

describe("ResourceType", () => {
  test("should keep the frozen strings and label every type", () => {
    // Setup
    const types = Object.values(ResourceType);

    // Action
    const labels = types.map((type) => RESOURCE_LABEL[type]);

    // Assert
    expect(types).toEqual(["gateway", "relay", "kmip", "agentVaultProxy"]);
    expect(labels).toEqual(["Gateway", "Relay", "KMIP server", "Agent Vault proxy"]);
  });
});
