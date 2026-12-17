import { describe, expect, it } from "vitest";

import { AgentVaultResponseMaskingPreset } from "@app/hooks/api/agentVault/enums";

import {
  buildResponseMasking,
  maskingJsonKeyError,
  maskingPatternError,
  responseMaskingSummary
} from "./agentVaultResponseMasking";

describe("maskingPatternError", () => {
  it("accepts a pattern RE2 can run", () => {
    expect(maskingPatternError("SN-\\d{1,6}", [])).toBeNull();
  });

  it("accepts RE2 syntax JavaScript doesn't, leaving it to the API", () => {
    expect(maskingPatternError("(?i)secret", [])).toBeNull();
    expect(maskingPatternError("(?i:sn)-\\d+", [])).toBeNull();
    expect(maskingPatternError("\\Atoken\\z", [])).toBeNull();
  });

  it("still finds an RE2 flag group that matches empty text", () => {
    expect(maskingPatternError("(?i)a*", [])).toMatch(/empty text/);
  });

  it("refuses lookarounds and backreferences, which RE2 has no syntax for", () => {
    expect(maskingPatternError("(?<=id:)\\d+", [])).toMatch(/Lookarounds/);
    expect(maskingPatternError("(a)\\1", [])).toMatch(/backreferences/);
  });

  it("refuses a pattern that matches empty text, and says how to fix it", () => {
    expect(maskingPatternError("\\d*", [])).toBe(
      "This pattern also matches empty text. Make it match at least one character, such as with + instead of *."
    );
  });

  it("refuses a duplicate", () => {
    expect(maskingPatternError("x+", ["x+"])).toMatch(/already/);
  });
});

describe("maskingJsonKeyError", () => {
  it("refuses a key already listed in another case", () => {
    expect(maskingJsonKeyError("SerialNumber", ["serialnumber"])).toMatch(/already/);
    expect(maskingJsonKeyError("serial", ["ip"])).toBeNull();
  });
});

describe("buildResponseMasking", () => {
  it("sends null when nothing is chosen", () => {
    expect(buildResponseMasking({ presets: [], patterns: [], jsonKeys: [] })).toBeNull();
  });

  it("keeps presets in their canonical order", () => {
    expect(
      buildResponseMasking({
        presets: [AgentVaultResponseMaskingPreset.Jwt, AgentVaultResponseMaskingPreset.Email],
        patterns: [],
        jsonKeys: ["serial"]
      })
    ).toEqual({
      presets: [AgentVaultResponseMaskingPreset.Email, AgentVaultResponseMaskingPreset.Jwt],
      patterns: [],
      jsonKeys: ["serial"]
    });
  });
});

describe("responseMaskingSummary", () => {
  it("names presets and counts the rest", () => {
    expect(
      responseMaskingSummary({
        presets: [AgentVaultResponseMaskingPreset.IpAddress],
        patterns: ["a+", "b+"],
        jsonKeys: ["serial"]
      })
    ).toEqual(["IP addresses", "2 patterns", "1 JSON key"]);
  });
});
