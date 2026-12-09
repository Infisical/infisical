import { describe, expect, it } from "vitest";

import { joinSeconds, splitSeconds } from "@app/hooks/useSecondsDuration";

describe("splitSeconds", () => {
  it.each([
    ["7776000", { amount: "90", unit: "d" }],
    ["2592000", { amount: "30", unit: "d" }],
    ["7200", { amount: "2", unit: "h" }],
    ["129600", { amount: "36", unit: "h" }],
    ["120", { amount: "2", unit: "m" }],
    ["5000", { amount: "5000", unit: "s" }]
  ])("shows %s seconds in its largest whole unit", (seconds, expected) => {
    expect(splitSeconds(seconds, "d")).toEqual(expected);
  });

  it("never picks weeks, even for a whole number of weeks", () => {
    expect(splitSeconds("604800", "d")).toEqual({ amount: "7", unit: "d" });
  });

  it("keeps the given unit for 0, which has no unit of its own", () => {
    expect(splitSeconds("0", "d")).toEqual({ amount: "0", unit: "d" });
    expect(splitSeconds("0", "h")).toEqual({ amount: "0", unit: "h" });
  });

  it("keeps the given unit for an empty value", () => {
    expect(splitSeconds("", "h")).toEqual({ amount: "", unit: "h" });
  });
});

describe("joinSeconds", () => {
  it.each([
    [{ amount: "90", unit: "d" } as const, "7776000"],
    [{ amount: "2", unit: "h" } as const, "7200"],
    [{ amount: "5", unit: "m" } as const, "300"],
    [{ amount: "45", unit: "s" } as const, "45"],
    [{ amount: "0", unit: "d" } as const, "0"]
  ])("converts %o to %s seconds", (draft, expected) => {
    expect(joinSeconds(draft)).toBe(expected);
  });

  it.each(["", "1.5", "1e3", "-5"])("passes the non-whole amount %j on unconverted", (amount) => {
    expect(joinSeconds({ amount, unit: "d" })).toBe(amount);
  });

  it("round trips every whole-unit value", () => {
    ["1", "59", "60", "3600", "86400", "7776000", "315360000"].forEach((seconds) => {
      expect(joinSeconds(splitSeconds(seconds, "d"))).toBe(seconds);
    });
  });
});
