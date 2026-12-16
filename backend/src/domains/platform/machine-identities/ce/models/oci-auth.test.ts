import { describe, expect, test } from "vitest";

import { AccessTokenPolicy } from "./access-token-policy";
import { OciAuth } from "./oci-auth";

const TENANCY = "ocid1.tenancy.oc1..aaaaaaaatenancy";

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const ociAuthWith = (allowedUsernames: string | null) =>
  OciAuth.create({ identityId: "identity-1", policy, tenancyOcid: TENANCY, allowedUsernames });

describe("OciAuth.create", () => {
  test("should store the config as an iam type", () => {
    expect(ociAuthWith(null).toJSON()).toMatchObject({ type: "iam", tenancyOcid: TENANCY, allowedUsernames: null });
  });
});

describe("OciAuth.findCallerRefusal", () => {
  test("should allow a user of the tenancy on the list, ignoring spaces around entries", () => {
    expect(
      ociAuthWith("ci, app@example.com").findCallerRefusal({ compartmentId: TENANCY, name: "app@example.com" })
    ).toBe(null);
  });

  test("should allow any user of the tenancy when no usernames are set", () => {
    expect(ociAuthWith(null).findCallerRefusal({ compartmentId: TENANCY, name: "anyone" })).toBe(null);
  });

  test("should refuse a user of another tenancy before checking the username", () => {
    expect(
      ociAuthWith("app@example.com").findCallerRefusal({
        compartmentId: "ocid1.tenancy.oc1..other",
        name: "app@example.com"
      })
    ).toEqual({ reasonCode: "tenancy_not_allowed", message: "Access denied: OCI account isn't part of tenancy." });
  });

  test("should refuse a username not on the list", () => {
    expect(ociAuthWith("app@example.com").findCallerRefusal({ compartmentId: TENANCY, name: "ci" })).toEqual({
      reasonCode: "username_not_allowed",
      message: "Access denied: OCI account username not allowed."
    });
  });
});

describe("OciAuth.update", () => {
  test("should clear the usernames when given null and write the policy", () => {
    // Setup
    const ociAuth = ociAuthWith("app@example.com");
    const newPolicy = AccessTokenPolicy.create({ ...policy.toJSON(), accessTokenTTL: 1800 });

    // Action
    ociAuth.update({ tenancyOcid: TENANCY, allowedUsernames: null }, newPolicy);

    // Assert
    expect(ociAuth.toJSON()).toMatchObject({ tenancyOcid: TENANCY, allowedUsernames: null, accessTokenTTL: 1800 });
  });
});
