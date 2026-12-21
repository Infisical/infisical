import { describe, expect, test } from "vitest";

import { matchesSearchCondition } from "./match";

describe("matchesSearchCondition", () => {
  test("should never match a null column", () => {
    // Setup
    const values = [null];

    // Action and Assert
    expect(matchesSearchCondition(values, "admin")).toBe(false);
    expect(matchesSearchCondition(values, { $neq: "admin" })).toBe(false);
    expect(matchesSearchCondition(values, { $in: ["admin"] })).toBe(false);
    expect(matchesSearchCondition(values, { $contains: "a" } as never)).toBe(false);
  });

  test("should match when any column matches", () => {
    // Setup
    const values = [null, "deployer", "custom"];

    // Action and Assert
    expect(matchesSearchCondition(values, { $eq: "deployer" })).toBe(true);
    expect(matchesSearchCondition(values, { $neq: "custom" })).toBe(true);
    expect(matchesSearchCondition(values, { $in: ["viewer", "custom"] })).toBe(true);
    expect(matchesSearchCondition(values, { $in: ["viewer"] })).toBe(false);
  });

  test("should require every operator of a condition", () => {
    // Setup
    const values = ["release-bot"];

    // Action and Assert
    expect(matchesSearchCondition(values, { $contains: "release", $neq: "release-bot" } as never)).toBe(false);
    expect(matchesSearchCondition(values, { $contains: "release", $neq: "other" } as never)).toBe(true);
  });

  test("should take $contains case-insensitively, with % and _ literal", () => {
    // Setup
    const values = ["Deploy_Bot"];

    // Action and Assert
    expect(matchesSearchCondition(values, { $contains: "DEPLOY_" } as never)).toBe(true);
    expect(matchesSearchCondition(values, { $contains: "deploy%" } as never)).toBe(false);
    expect(matchesSearchCondition(["deployXbot"], { $contains: "deploy_bot" } as never)).toBe(false);
  });

  test("should refuse an operand of the wrong type", () => {
    // Action and Assert
    expect(() => matchesSearchCondition(["a"], { $in: "a" } as never)).toThrow();
    expect(() => matchesSearchCondition(["a"], { $contains: ["a"] } as never)).toThrow();
  });
});
