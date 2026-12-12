import { describe, expect, it } from "vitest";

import { getRawValueByDot } from "./dot-access";

describe("getRawValueByDot", () => {
  it("should return an array claim as-is", () => {
    expect(getRawValueByDot({ groups: ["devs", "ops"] }, "groups")).toEqual(["devs", "ops"]);
  });

  it("should read a nested claim", () => {
    expect(
      getRawValueByDot({ resource_access: { infisical: { roles: ["admin"] } } }, "resource_access.infisical.roles")
    ).toEqual(["admin"]);
  });

  it("should return falsy values rather than treating them as missing", () => {
    expect(getRawValueByDot({ active: false }, "active")).toBe(false);
    expect(getRawValueByDot({ count: 0 }, "count")).toBe(0);
    expect(getRawValueByDot({ role: "" }, "role")).toBe("");
    expect(getRawValueByDot({ role: null }, "role")).toBeNull();
  });

  it("should return undefined for an absent path", () => {
    expect(getRawValueByDot({ groups: ["devs"] }, "teams")).toBeUndefined();
    expect(getRawValueByDot({ groups: ["devs"] }, "groups.name")).toBeUndefined();
    expect(getRawValueByDot(null, "groups")).toBeUndefined();
  });
});
