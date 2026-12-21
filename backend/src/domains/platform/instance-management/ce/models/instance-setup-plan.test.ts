import { RuleViolationError } from "@app/domains/lib/errors";

import { InstanceSetupPlan } from "./instance-setup-plan";

describe("InstanceSetupPlan.forConsole", () => {
  const input = { email: "  Ada@Example.com ", password: "pw", firstName: "Ada" };

  test("should describe a person setting the instance up from the setup page", () => {
    // Action
    const plan = InstanceSetupPlan.forConsole({ ...input, lastName: "Lovelace", organizationName: "Analytical" });

    // Assert
    expect(plan).toMatchObject({
      email: "ada@example.com",
      firstName: "Ada",
      lastName: "Lovelace",
      organizationName: "Analytical",
      createsAdminIdentity: false,
      signsAdminIn: true,
      checksBreachedPassword: true,
      duplicateMatch: "username",
      needsKeyPlaceholder: false,
      signupMethod: "admin_init"
    });
  });

  test.each([
    [{ defaultOrganizationName: "From Env" }, "From Env"],
    [{}, "Admin Org"]
  ])("should name the organization from %j when the person names none", (defaults, expected) => {
    // Action
    const plan = InstanceSetupPlan.forConsole({ ...input, ...defaults });

    // Assert
    expect(plan.organizationName).toBe(expected);
  });

  test("should word its refusals the way the setup page expects", () => {
    // Setup
    const plan = InstanceSetupPlan.forConsole(input);

    // Assert
    expect(plan.alreadySetUp()).toEqual(
      new RuleViolationError({
        name: "SUPER_ADMIN_INSTANCE_ALREADY_SET_UP",
        message: "Admin account has already been set up"
      })
    );
    expect(plan.duplicateAccount()).toEqual(
      new RuleViolationError({ name: "Admin sign up", message: "User already exists" })
    );
  });
});

describe("InstanceSetupPlan.forBootstrap", () => {
  const input = { email: " Ops@Example.com", password: "pw", organizationName: "Ops" };

  test("should describe automation that gets an admin machine identity", () => {
    // Action
    const plan = InstanceSetupPlan.forBootstrap(input);

    // Assert
    expect(plan).toMatchObject({
      email: "ops@example.com",
      firstName: "Admin",
      lastName: "User",
      organizationName: "Ops",
      createsAdminIdentity: true,
      signsAdminIn: false,
      checksBreachedPassword: false,
      duplicateMatch: "email",
      needsKeyPlaceholder: true,
      signupMethod: "admin_bootstrap"
    });
  });

  test("should word its refusals the way the CLI expects", () => {
    // Setup
    const plan = InstanceSetupPlan.forBootstrap(input);

    // Assert
    expect(plan.alreadySetUp()).toEqual(
      new RuleViolationError({
        name: "SUPER_ADMIN_INSTANCE_ALREADY_SET_UP",
        message: "Instance has already been set up"
      })
    );
    expect(plan.duplicateAccount()).toEqual(
      new RuleViolationError({ name: "Instance initialization", message: "User already exists" })
    );
  });
});
