import { randomUUID } from "node:crypto";

import { LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

import { Identity } from "./identity";

const ESC = String.fromCharCode(0x1b);

describe("Identity.create", () => {
  test("should create an org identity with a fresh id and no delete protection by default", () => {
    // Setup
    const orgId = randomUUID();

    // Action
    const identity = Identity.create({ name: "ci-runner", orgId });

    // Assert
    expect(identity.toJSON()).toMatchObject({ name: "ci-runner", orgId, projectId: null, hasDeleteProtection: false });
    expect(identity.isProjectManaged()).toBe(false);
  });

  test("should refuse a name with control or escape characters", () => {
    // Setup
    const name = `bad${ESC}[31mname`;

    // Action
    const create = () => Identity.create({ name, orgId: randomUUID() });

    // Assert
    expect(create).toThrow(LOG_UNSAFE_TEXT_MESSAGE);
  });
});

describe("Identity.rename", () => {
  test("should keep an existing unsafe name when it is sent back unchanged", () => {
    // Setup
    const name = `legacy${ESC}[0m`;
    const identity = Identity.restore({
      id: randomUUID(),
      name,
      orgId: randomUUID(),
      projectId: null,
      hasDeleteProtection: false,
      isDisabled: false,
      authMethod: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      version: "1"
    });

    // Action
    identity.rename(name);

    // Assert
    expect(identity.name).toBe(name);
  });

  test("should refuse a new unsafe name and keep the old one", () => {
    // Setup
    const identity = Identity.create({ name: "ok", orgId: randomUUID() });

    // Action
    const rename = () => identity.rename(`x${ESC}[1m`);

    // Assert
    expect(rename).toThrow(LOG_UNSAFE_TEXT_MESSAGE);
    expect(identity.name).toBe("ok");
  });
});

describe("Identity.assertNotProjectManaged", () => {
  test("should refuse an org-level change to a project-managed identity", () => {
    // Setup
    const identity = Identity.create({ name: "p", orgId: randomUUID(), projectId: randomUUID() });

    // Action
    const assert = () => identity.assertNotProjectManaged();

    // Assert
    expect(assert).toThrow("Identity is managed by project");
  });
});

describe("Identity.assertDeletable", () => {
  test("should refuse to delete a protected identity until protection is turned off", () => {
    // Setup
    const identity = Identity.create({ name: "p", orgId: randomUUID(), hasDeleteProtection: true });

    // Action
    const whileProtected = () => identity.assertDeletable();

    // Assert
    expect(whileProtected).toThrow("Identity has delete protection");
    identity.disableDeleteProtection();
    expect(() => identity.assertDeletable()).not.toThrow();
  });

  test("should refuse with the message the caller words the refusal in", () => {
    // Setup
    const identity = Identity.create({ name: "p", orgId: randomUUID(), hasDeleteProtection: true });

    // Action
    const assert = () => identity.assertDeletable("Cannot delete identity while delete protection is enabled");

    // Assert
    expect(assert).toThrow("Cannot delete identity while delete protection is enabled");
  });
});

describe("Identity.enableDeleteProtection", () => {
  test("should leave updatedAt alone when protection is already on", () => {
    // Setup
    const createdAt = new Date("2024-01-01T00:00:00Z");
    const identity = Identity.create({ name: "p", orgId: randomUUID(), hasDeleteProtection: true }, createdAt);

    // Action
    identity.enableDeleteProtection(new Date("2025-01-01T00:00:00Z"));

    // Assert
    expect(identity.updatedAt).toEqual(createdAt);
  });

  test("should turn protection on and move updatedAt", () => {
    // Setup
    const later = new Date("2025-01-01T00:00:00Z");
    const identity = Identity.create({ name: "p", orgId: randomUUID() }, new Date("2024-01-01T00:00:00Z"));

    // Action
    identity.enableDeleteProtection(later);

    // Assert
    expect(identity.hasDeleteProtection).toBe(true);
    expect(identity.updatedAt).toEqual(later);
  });
});

describe("Identity.assertCanBeRenamedTo", () => {
  test("should refuse a new unsafe name without renaming", () => {
    // Setup
    const identity = Identity.create({ name: "ok", orgId: randomUUID() });

    // Action
    const assert = () => identity.assertCanBeRenamedTo(`x${ESC}[1m`);

    // Assert
    expect(assert).toThrow(LOG_UNSAFE_TEXT_MESSAGE);
    expect(identity.name).toBe("ok");
  });
});

describe("Identity.isOwnedBy", () => {
  test("should tell its own org from a sub-org reaching it through a membership", () => {
    // Setup
    const orgId = randomUUID();
    const identity = Identity.create({ name: "p", orgId });

    // Action
    const results = [identity.isOwnedBy(orgId), identity.isOwnedBy(randomUUID())];

    // Assert
    expect(results).toEqual([true, false]);
  });
});

describe("Identity.applyEdits", () => {
  test("should disable and enable only when the flag is sent", () => {
    // Setup
    const identity = Identity.create({ name: "ci", orgId: randomUUID() });

    // Action
    identity.applyEdits({ name: "ci-2" });
    const untouched = identity.isDisabled;
    identity.applyEdits({ isDisabled: true });
    const disabled = identity.isDisabled;
    identity.applyEdits({ isDisabled: false });

    // Assert
    expect([untouched, disabled, identity.isDisabled]).toEqual([false, true, false]);
  });
});

describe("Identity.wouldChangeDisabled", () => {
  test("should report a change only for a value that differs from the stored flag", () => {
    // Setup
    const identity = Identity.create({ name: "ci", orgId: randomUUID(), isDisabled: true });

    // Action
    const results = [
      identity.wouldChangeDisabled(undefined),
      identity.wouldChangeDisabled(true),
      identity.wouldChangeDisabled(false)
    ];

    // Assert
    expect(results).toEqual([false, false, true]);
  });
});

describe("Identity.assertNotDisabled", () => {
  test("should refuse a disabled identity with the details the failed login audit reads", () => {
    // Setup
    const orgId = randomUUID();
    const identity = Identity.create({ name: "ci", orgId, isDisabled: true });

    // Action
    let refusal: unknown;
    try {
      identity.assertNotDisabled();
    } catch (error) {
      refusal = error;
    }

    // Assert
    expect(refusal).toMatchObject({
      message: "Failed to authenticate: this machine identity is disabled. Ask an admin to enable it.",
      details: { reasonCode: "identity_disabled", identityId: identity.id, orgId, identityName: "ci" }
    });
  });

  test("should let an enabled identity through", () => {
    // Setup
    const identity = Identity.create({ name: "ci", orgId: randomUUID() });

    // Action
    const assert = () => identity.assertNotDisabled();

    // Assert
    expect(assert).not.toThrow();
  });
});
