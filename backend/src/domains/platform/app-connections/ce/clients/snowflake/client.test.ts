import { describe, expect, test } from "vitest";

import { escapeSnowflakeStringLiteral } from "./client";

describe("escapeSnowflakeStringLiteral", () => {
  test("leaves plain names unchanged", () => {
    expect(escapeSnowflakeStringLiteral("ANALYTICS_DB")).toBe("ANALYTICS_DB");
  });

  test("doubles single quotes", () => {
    expect(escapeSnowflakeStringLiteral("o'brien")).toBe("o''brien");
  });

  test("escapes a trailing backslash so it cannot end the literal", () => {
    expect(escapeSnowflakeStringLiteral("ops\\")).toBe("ops\\\\");
  });

  test("escapes a backslash before a quote so the quote stays inside the literal", () => {
    expect(escapeSnowflakeStringLiteral("a\\' OR 1=1 --")).toBe("a\\\\'' OR 1=1 --");
  });
});
