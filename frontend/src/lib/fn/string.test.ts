import { describe, expect, test } from "vitest";

import { formatSessionUserAgent } from "./string";

describe("formatSessionUserAgent", () => {
  test("reports iPhone Safari as iOS on a phone, not macOS on a desktop", () => {
    expect(
      formatSessionUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
      )
    ).toEqual({ os: "iOS", browser: "Safari", device: "Mobile" });
  });

  test("reports iPad Safari as iOS on a tablet, not macOS on a desktop", () => {
    expect(
      formatSessionUserAgent(
        "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
      )
    ).toEqual({ os: "iOS", browser: "Safari", device: "Tablet" });
  });

  test("still reports a Mac desktop Safari user agent as macOS on a desktop", () => {
    expect(
      formatSessionUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"
      )
    ).toEqual({ os: "macOS", browser: "Safari", device: "Desktop" });
  });
});
