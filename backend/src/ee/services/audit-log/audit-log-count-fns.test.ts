import { describe, expect, test } from "vitest";

import { AUDIT_LOG_MATCH_COUNT_CAP, toCappedMatchCount } from "./audit-log-count-fns";

describe("toCappedMatchCount", () => {
  test("returns an exact count below the cap", () => {
    expect(toCappedMatchCount(105)).toEqual({ count: 105, truncated: false });
  });

  test("returns an exact count at the cap", () => {
    expect(toCappedMatchCount(AUDIT_LOG_MATCH_COUNT_CAP)).toEqual({
      count: AUDIT_LOG_MATCH_COUNT_CAP,
      truncated: false
    });
  });

  test("caps a count one past the limit", () => {
    expect(toCappedMatchCount(AUDIT_LOG_MATCH_COUNT_CAP + 1)).toEqual({
      count: AUDIT_LOG_MATCH_COUNT_CAP,
      truncated: true
    });
  });
});
