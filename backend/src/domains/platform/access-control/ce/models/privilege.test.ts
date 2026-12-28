import { Actor } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";

import { Privilege } from "./privilege";

const readSecrets = [{ subject: "secrets", action: ["read"] }];
const writeSecrets = [{ subject: "secrets", action: ["edit"] }];

const permanent = () =>
  Privilege.create({
    projectId: "project-1",
    actor: Actor.identity("identity-1"),
    name: "extra",
    rules: readSecrets,
    isTemporary: false
  });

describe("Privilege.create", () => {
  test("should hold a permanent privilege that is always active", () => {
    // Action
    const privilege = permanent();

    // Assert
    expect(privilege.actor?.equals(Actor.identity("identity-1"))).toBe(true);
    expect(privilege.isActive(new Date("2100-01-01"))).toBe(true);
    expect(privilege.unpackedRules()).toEqual([expect.objectContaining(readSecrets[0])]);
  });

  test("should end temporary access the range after its start time", () => {
    // Action
    const privilege = Privilege.create({
      projectId: "project-1",
      actor: Actor.user("user-1"),
      name: "temp",
      rules: readSecrets,
      isTemporary: true,
      temporaryRange: "2h",
      temporaryAccessStartTime: "2030-01-01T00:00:00.000Z"
    });

    // Assert
    expect(privilege.temporaryAccessEndTime?.toISOString()).toBe("2030-01-01T02:00:00.000Z");
    expect(privilege.isActive(new Date("2030-01-01T01:59:00.000Z"))).toBe(true);
    expect(privilege.isActive(new Date("2030-01-01T02:01:00.000Z"))).toBe(false);
  });

  test("should refuse temporary access without a start time or range", () => {
    // Action
    const create = () =>
      Privilege.create({
        projectId: "project-1",
        actor: Actor.user("user-1"),
        name: "temp",
        rules: readSecrets,
        isTemporary: true,
        temporaryRange: "1h"
      });

    // Assert
    expect(create).toThrow(new RuleViolationError({ message: "Temporary mode expects start time and range" }));
  });

  test("should refuse an unparseable range or start time instead of storing an invalid end time", () => {
    // Setup
    const create = (temporaryRange: string, temporaryAccessStartTime: string) => () =>
      Privilege.create({
        projectId: "project-1",
        actor: Actor.user("user-1"),
        name: "temp",
        rules: readSecrets,
        isTemporary: true,
        temporaryRange,
        temporaryAccessStartTime
      });

    // Assert
    expect(create("soon", "2030-01-01T00:00:00.000Z")).toThrow("Temporary mode expects start time and range");
    expect(create("1h", "not-a-date")).toThrow("Temporary mode expects start time and range");
  });

  test("should keep the name and rules it holds when the change leaves them out", () => {
    // Setup
    const privilege = permanent();

    // Action
    const changed = privilege.change({ name: undefined, rules: undefined });

    // Assert
    expect(changed.name).toBe("extra");
    expect(changed.unpackedRules()).toEqual(privilege.unpackedRules());
  });

  test("should keep the rules it holds when it turns temporary without new rules", () => {
    // Setup
    const privilege = permanent();

    // Action
    const changed = privilege.change({
      isTemporary: true,
      temporaryRange: "1d",
      temporaryAccessStartTime: "2030-01-01T00:00:00.000Z"
    });

    // Assert
    expect(changed.unpackedRules()).toEqual(privilege.unpackedRules());
    expect(changed.temporaryAccessEndTime?.toISOString()).toBe("2030-01-02T00:00:00.000Z");
  });

  test("should recompute the end time from the start time it holds when only the range changes", () => {
    // Setup
    const temporary = permanent().change({
      isTemporary: true,
      temporaryRange: "1h",
      temporaryAccessStartTime: "2030-01-01T00:00:00.000Z"
    });

    // Action
    const changed = temporary.change({ temporaryRange: "3h", rules: writeSecrets });

    // Assert
    expect(changed.temporaryAccessEndTime?.toISOString()).toBe("2030-01-01T03:00:00.000Z");
    expect(changed.unpackedRules()).toEqual([expect.objectContaining(writeSecrets[0])]);
  });

  test("should make a temporary privilege permanent and active again", () => {
    // Setup
    const expired = permanent().change({
      isTemporary: true,
      temporaryRange: "1h",
      temporaryAccessStartTime: "2000-01-01T00:00:00.000Z"
    });

    // Action
    const changed = expired.change({ isTemporary: false });

    // Assert
    expect(expired.isActive()).toBe(false);
    expect(changed.isTemporary).toBe(false);
    expect(changed.isActive()).toBe(true);
  });
});
