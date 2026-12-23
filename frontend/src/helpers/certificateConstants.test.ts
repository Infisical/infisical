import { describe, expect, it } from "vitest";

import { MS_APPLICATION_POLICIES_OID, validateCustomExtensionValue } from "./certificateConstants";

const MALFORMED =
  "Value must be a comma-separated list of object identifiers with no spaces, for example 1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2";
const BAD_OID =
  "Each object identifier must be at most 64 characters, and its second number must be 39 or lower when it starts with 0 or 1";
const listOf = (count: number) =>
  Array.from({ length: count }, (_, index) => `1.3.6.1.4.1.99999.${index}`).join(",");

describe("application policies validation", () => {
  it.each([
    ["", MALFORMED],
    ["1.3.6.1.5.5.7.3.1, 1.3.6.1.5.5.7.3.2", MALFORMED],
    ["abc", MALFORMED],
    ["1.50.1", BAD_OID],
    ["2.25.4294967296", "Each number in an object identifier must be 4294967295 or lower"],
    [`1.3.${"9".repeat(15)}.${"9".repeat(15)}.${"9".repeat(15)}.${"9".repeat(15)}`, BAD_OID],
    [
      "1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2,1.3.6.1.5.5.7.3.1",
      "Object identifier 1.3.6.1.5.5.7.3.1 is listed more than once"
    ],
    [listOf(21), "Application policies can list at most 20 object identifiers"]
  ])("refuses %s", (value, message) => {
    expect(validateCustomExtensionValue(MS_APPLICATION_POLICIES_OID, value)).toBe(message);
  });

  it.each([
    "1.3.6.1.5.2.3.5,1.3.6.1.4.1.311.20.2.2,1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2",
    "2.999.1",
    "1.2.4294967295",
    listOf(20)
  ])("accepts %s", (value) => {
    expect(validateCustomExtensionValue(MS_APPLICATION_POLICIES_OID, value)).toBeNull();
  });
});
