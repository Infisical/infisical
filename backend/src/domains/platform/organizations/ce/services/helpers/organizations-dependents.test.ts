import { OrganizationsDependents } from "./organizations-dependents";

describe("OrganizationsDependents.register", () => {
  test("should serve the registered org auth method directory", async () => {
    // Setup
    const dependents = new OrganizationsDependents();
    const methods = new Map([["org", "saml"]]);
    dependents.register({ orgAuthMethodDirectory: { findOrgAuthMethods: async () => methods } });

    // Action
    const found = await dependents.orgAuthMethodDirectory.findOrgAuthMethods(["org"]);

    // Assert
    expect(found).toBe(methods);
    expect(() => dependents.assertRegistered()).not.toThrow();
  });

  test("should refuse a second registration", () => {
    // Setup
    const dependents = new OrganizationsDependents();
    const orgAuthMethodDirectory = { findOrgAuthMethods: async () => new Map<string, string>() };
    dependents.register({ orgAuthMethodDirectory });

    // Action
    const act = () => dependents.register({ orgAuthMethodDirectory });

    // Assert
    expect(act).toThrow("Organizations' dependents were already registered");
  });

  test("should refuse to read the directory before registration", async () => {
    // Setup
    const dependents = new OrganizationsDependents();

    // Action
    const read = dependents.orgAuthMethodDirectory.findOrgAuthMethods(["org"]);

    // Assert
    await expect(read).rejects.toThrow("Organizations' dependents were never registered");
    expect(() => dependents.assertRegistered()).toThrow("Organizations' dependents were never registered");
  });
});
