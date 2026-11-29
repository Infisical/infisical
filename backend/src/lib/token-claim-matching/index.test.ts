import { describe, expect, it } from "vitest";

import { doesClaimValueMatchPolicy } from "./index";

describe("doesClaimValueMatchPolicy", () => {
  describe("string claims", () => {
    it("should match an exact value", () => {
      expect(doesClaimValueMatchPolicy("infisical", "infisical")).toBe(true);
    });

    it("should match a glob pattern", () => {
      expect(doesClaimValueMatchPolicy("eng-platform", "eng-*")).toBe(true);
    });

    it("should reject a non-matching value", () => {
      expect(doesClaimValueMatchPolicy("api", "infisical")).toBe(false);
    });
  });

  describe("boolean and number claims", () => {
    it("should match booleans against their policy spelling", () => {
      expect(doesClaimValueMatchPolicy(true, "true")).toBe(true);
      expect(doesClaimValueMatchPolicy(false, "true")).toBe(false);
    });

    it("should match numbers against their policy spelling", () => {
      expect(doesClaimValueMatchPolicy(42, "42")).toBe(true);
      expect(doesClaimValueMatchPolicy(42, "43")).toBe(false);
    });
  });

  describe("array claims", () => {
    it("should match a Kubernetes ServiceAccount audience array", () => {
      expect(doesClaimValueMatchPolicy(["api", "infisical"], "infisical")).toBe(true);
    });

    it("should match a glob after a non-matching entry", () => {
      expect(doesClaimValueMatchPolicy(["api", "eng-platform"], "eng-*")).toBe(true);
    });

    it("should match boolean and number entries inside arrays", () => {
      expect(doesClaimValueMatchPolicy([false, true], "true")).toBe(true);
    });

    it("should reject an array with no matching entry", () => {
      expect(doesClaimValueMatchPolicy(["api", "vault"], "infisical")).toBe(false);
    });

    it("should reject an empty array", () => {
      expect(doesClaimValueMatchPolicy([], "infisical")).toBe(false);
    });

    it("should match inside nested arrays", () => {
      expect(doesClaimValueMatchPolicy([["infisical"]], "infisical")).toBe(true);
    });

    it("should never throw on a malformed object entry", () => {
      expect(doesClaimValueMatchPolicy(["api", { iss: "evil" }], "infisical")).toBe(false);
      expect(doesClaimValueMatchPolicy({ iss: "evil" }, "infisical")).toBe(false);
    });
  });
});
