import { describe, expect, it } from "vitest";

import {
  doesAudienceMatchPolicy,
  doesBoundClaimValueMatchPolicy,
  doesClaimValueMatchPolicy,
  doesSingleClaimValueMatchPolicy
} from "./index";

describe("doesAudienceMatchPolicy", () => {
  describe("string audiences", () => {
    it("should match an exact value", () => {
      expect(doesAudienceMatchPolicy("infisical", "infisical")).toBe(true);
    });

    it("should match a glob pattern", () => {
      expect(doesAudienceMatchPolicy("eng-platform", "eng-*")).toBe(true);
    });

    it("should reject a non-matching value", () => {
      expect(doesAudienceMatchPolicy("api", "infisical")).toBe(false);
    });
  });

  describe("array audiences", () => {
    it("should match a Kubernetes ServiceAccount audience array", () => {
      expect(doesAudienceMatchPolicy(["api", "infisical"], "infisical")).toBe(true);
    });

    it("should match a glob after a non-matching entry", () => {
      expect(doesAudienceMatchPolicy(["api", "eng-platform"], "eng-*")).toBe(true);
    });

    it("should reject an array with no matching entry", () => {
      expect(doesAudienceMatchPolicy(["api", "vault"], "infisical")).toBe(false);
    });

    it("should reject an empty array", () => {
      expect(doesAudienceMatchPolicy([], "infisical")).toBe(false);
    });

    it("should reject a nested array", () => {
      expect(doesAudienceMatchPolicy([["infisical"]], "infisical")).toBe(false);
    });
  });

  describe("malformed audiences", () => {
    it("should reject a boolean audience for a non-boolean policy", () => {
      expect(doesAudienceMatchPolicy(false, "infisical")).toBe(false);
      expect(doesAudienceMatchPolicy(true, "infisical")).toBe(false);
    });

    it("should reject a boolean entry inside an audience array", () => {
      expect(doesAudienceMatchPolicy(["other", false], "infisical")).toBe(false);
    });

    it("should reject a number audience", () => {
      expect(doesAudienceMatchPolicy(42, "infisical")).toBe(false);
      expect(doesAudienceMatchPolicy(["other", 42], "infisical")).toBe(false);
    });

    it("should reject an object audience", () => {
      expect(doesAudienceMatchPolicy({ aud: "infisical" }, "infisical")).toBe(false);
      expect(doesAudienceMatchPolicy(["other", { aud: "infisical" }], "infisical")).toBe(false);
    });

    it("should reject a missing audience", () => {
      expect(doesAudienceMatchPolicy(null, "infisical")).toBe(false);
      expect(doesAudienceMatchPolicy(undefined, "infisical")).toBe(false);
    });
  });
});

describe("doesSingleClaimValueMatchPolicy", () => {
  it("should match a single string value", () => {
    expect(doesSingleClaimValueMatchPolicy("infisical", "infisical")).toBe(true);
    expect(doesSingleClaimValueMatchPolicy("eng-platform", "eng-*")).toBe(true);
    expect(doesSingleClaimValueMatchPolicy("api", "infisical")).toBe(false);
  });

  it("should match a single boolean or number", () => {
    expect(doesSingleClaimValueMatchPolicy(true, "true")).toBe(true);
    expect(doesSingleClaimValueMatchPolicy(42, "42")).toBe(true);
  });

  it("should reject an array even when an entry matches", () => {
    expect(doesSingleClaimValueMatchPolicy(["infisical"], "infisical")).toBe(false);
    expect(doesSingleClaimValueMatchPolicy(["api", "infisical"], "infisical")).toBe(false);
  });

  it("should reject a malformed value", () => {
    expect(doesSingleClaimValueMatchPolicy({ sub: "infisical" }, "infisical")).toBe(false);
    expect(doesSingleClaimValueMatchPolicy(null, "infisical")).toBe(false);
    expect(doesSingleClaimValueMatchPolicy(undefined, "infisical")).toBe(false);
  });
});

describe("doesBoundClaimValueMatchPolicy", () => {
  it("should match a single-valued sub", () => {
    expect(doesBoundClaimValueMatchPolicy("sub", "allowed", "allowed")).toBe(true);
    expect(doesBoundClaimValueMatchPolicy("sub", "other", "allowed")).toBe(false);
  });

  it("should reject an array-valued sub even when an entry matches", () => {
    expect(doesBoundClaimValueMatchPolicy("sub", ["allowed", "other"], "allowed")).toBe(false);
  });

  it("should reject an array-valued iss even when an entry matches", () => {
    expect(
      doesBoundClaimValueMatchPolicy("iss", ["https://trusted", "https://other"], "https://trusted")
    ).toBe(false);
  });

  it("should reject an array-valued jti even when an entry matches", () => {
    expect(doesBoundClaimValueMatchPolicy("jti", ["abc", "token-123"], "token-123")).toBe(false);
  });

  it("should match array-valued claims such as groups", () => {
    expect(doesBoundClaimValueMatchPolicy("groups", ["ops", "devs"], "devs")).toBe(true);
    expect(doesBoundClaimValueMatchPolicy("groups", ["ops"], "devs")).toBe(false);
  });
});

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

  describe("boolean claims", () => {
    it("should match true and false against their exact spellings", () => {
      expect(doesClaimValueMatchPolicy(true, "true")).toBe(true);
      expect(doesClaimValueMatchPolicy(false, "false")).toBe(true);
    });

    it("should reject mismatched boolean spellings", () => {
      expect(doesClaimValueMatchPolicy(false, "true")).toBe(false);
      expect(doesClaimValueMatchPolicy(true, "false")).toBe(false);
    });

    it("should reject a boolean claim for a non-boolean policy", () => {
      expect(doesClaimValueMatchPolicy(false, "infisical")).toBe(false);
      expect(doesClaimValueMatchPolicy(["other", false], "infisical")).toBe(false);
    });
  });

  describe("number claims", () => {
    it("should match a number against its exact spelling", () => {
      expect(doesClaimValueMatchPolicy(42, "42")).toBe(true);
      expect(doesClaimValueMatchPolicy(42.5, "42.5")).toBe(true);
    });

    it("should reject a non-matching number", () => {
      expect(doesClaimValueMatchPolicy(42, "43")).toBe(false);
    });

    it("should reject a number prefix or padded spelling", () => {
      expect(doesClaimValueMatchPolicy(42, "42abc")).toBe(false);
      expect(doesClaimValueMatchPolicy(42, "042")).toBe(false);
    });
  });

  describe("array claims", () => {
    it("should match an entry inside a multi-valued claim", () => {
      expect(doesClaimValueMatchPolicy(["api", "infisical"], "infisical")).toBe(true);
    });

    it("should match a glob after a non-matching entry", () => {
      expect(doesClaimValueMatchPolicy(["api", "eng-platform"], "eng-*")).toBe(true);
    });

    it("should match boolean and number entries inside arrays", () => {
      expect(doesClaimValueMatchPolicy([false, true], "true")).toBe(true);
      expect(doesClaimValueMatchPolicy([1, 42], "42")).toBe(true);
    });

    it("should reject an array with no matching entry", () => {
      expect(doesClaimValueMatchPolicy(["api", "vault"], "infisical")).toBe(false);
    });

    it("should reject an empty array", () => {
      expect(doesClaimValueMatchPolicy([], "infisical")).toBe(false);
    });

    it("should reject a nested array rather than walk it", () => {
      expect(doesClaimValueMatchPolicy([["infisical"]], "infisical")).toBe(false);
    });

    it("should never throw on a malformed object entry", () => {
      expect(doesClaimValueMatchPolicy(["api", { iss: "evil" }], "infisical")).toBe(false);
      expect(doesClaimValueMatchPolicy({ iss: "evil" }, "infisical")).toBe(false);
    });
  });
});
