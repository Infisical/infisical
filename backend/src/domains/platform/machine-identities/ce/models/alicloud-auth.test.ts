import { describe, expect, test } from "vitest";

import { AccessTokenPolicy } from "./access-token-policy";
import { AliCloudAuth } from "./alicloud-auth";

const ROLE_ARN = "acs:ram::1234567890123456:role/app";
const USER_ARN = "acs:ram::1234567890123456:user/ci";

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const aliCloudAuthWith = (allowedArns: string) =>
  AliCloudAuth.create({ identityId: "identity-1", policy, allowedArns });

describe("AliCloudAuth.create", () => {
  test("should store the config as an iam type", () => {
    expect(aliCloudAuthWith(ROLE_ARN).toJSON()).toMatchObject({ type: "iam", allowedArns: ROLE_ARN });
  });
});

describe("AliCloudAuth.findCallerRefusal", () => {
  test("should allow an ARN on the list, ignoring spaces around entries", () => {
    expect(aliCloudAuthWith(`${ROLE_ARN}, ${USER_ARN}`).findCallerRefusal({ arn: USER_ARN })).toBe(null);
  });

  test("should refuse an ARN that only shares a prefix with an allowed one", () => {
    expect(aliCloudAuthWith(ROLE_ARN).findCallerRefusal({ arn: `${ROLE_ARN}-admin` })).toEqual({
      reasonCode: "arn_not_allowed",
      message: "Access denied: Alibaba Cloud account ARN not allowed."
    });
  });
});

describe("AliCloudAuth.update", () => {
  test("should replace the ARNs and write the policy", () => {
    // Setup
    const aliCloudAuth = aliCloudAuthWith(ROLE_ARN);
    const newPolicy = AccessTokenPolicy.create({ ...policy.toJSON(), accessTokenTTL: 1800 });

    // Action
    aliCloudAuth.update({ allowedArns: USER_ARN }, newPolicy);

    // Assert
    expect(aliCloudAuth.toJSON()).toMatchObject({ type: "iam", allowedArns: USER_ARN, accessTokenTTL: 1800 });
  });
});
