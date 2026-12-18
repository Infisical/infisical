import { describe, expect, test } from "vitest";

import { AccessTokenPolicy } from "./access-token-policy";
import { AwsAuth } from "./aws-auth";

const ACCOUNT_ID = "123456789012";
const ROLE_ARN = `arn:aws:iam::${ACCOUNT_ID}:role/app-role`;
const BINDING_MESSAGE = "Configure at least one allowed AWS account ID or principal ARN.";

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const create = (allowedAccountIds: string, allowedPrincipalArns: string) =>
  AwsAuth.create({
    identityId: "identity-1",
    policy,
    stsEndpoint: "https://sts.amazonaws.com/",
    allowedAccountIds,
    allowedPrincipalArns
  });

// A config stored before attach required a binding.
const unbound = () =>
  AwsAuth.restore({ ...create(ACCOUNT_ID, "").toJSON(), allowedAccountIds: "", allowedPrincipalArns: "" });

describe("AwsAuth.hasTrustBinding", () => {
  test.each([
    { allowedAccountIds: undefined, allowedPrincipalArns: undefined },
    { allowedAccountIds: "", allowedPrincipalArns: "" },
    { allowedAccountIds: "   ", allowedPrincipalArns: " " }
  ])("should be false when both lists are unset: %o", (binding) => {
    // Action
    const result = AwsAuth.hasTrustBinding(binding);

    // Assert
    expect(result).toBe(false);
  });

  test("should be true when only one list is set", () => {
    // Action
    const accountsOnly = AwsAuth.hasTrustBinding({ allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: "" });
    const arnsOnly = AwsAuth.hasTrustBinding({ allowedAccountIds: "", allowedPrincipalArns: ROLE_ARN });

    // Assert
    expect(accountsOnly).toBe(true);
    expect(arnsOnly).toBe(true);
  });
});

describe("AwsAuth.create", () => {
  test("should refuse a config with no account ID or principal ARN", () => {
    // Action
    const result = () => create("", "");

    // Assert
    expect(result).toThrow(BINDING_MESSAGE);
  });
});

describe("AwsAuth.update", () => {
  test("should refuse clearing the last allow list", () => {
    // Setup
    const awsAuth = create(ACCOUNT_ID, "");

    // Action
    const result = () => awsAuth.update({ allowedAccountIds: "" }, policy);

    // Assert
    expect(result).toThrow(BINDING_MESSAGE);
  });

  test("should refuse a change to a config that has no binding and does not add one", () => {
    // Setup
    const awsAuth = unbound();

    // Action
    const result = () => awsAuth.update({}, policy);

    // Assert
    expect(result).toThrow(BINDING_MESSAGE);
  });

  test("should allow clearing one list while the other stays set, and keep a list left out", () => {
    // Setup
    const awsAuth = create(ACCOUNT_ID, ROLE_ARN);

    // Action
    awsAuth.update({ allowedAccountIds: "" }, policy);

    // Assert
    expect(awsAuth.toJSON()).toMatchObject({ allowedAccountIds: "", allowedPrincipalArns: ROLE_ARN });
  });
});

describe("AwsAuth.findCallerRefusal", () => {
  test("should admit a caller in the allowed account and refuse one outside it", () => {
    // Setup
    const awsAuth = create(ACCOUNT_ID, "");

    // Action
    const allowed = awsAuth.findCallerRefusal({ accountId: ACCOUNT_ID, arn: ROLE_ARN });
    const refused = awsAuth.findCallerRefusal({ accountId: "999999999999", arn: ROLE_ARN });

    // Assert
    expect(allowed).toBeNull();
    expect(refused).toEqual({
      reasonCode: "account_id_not_allowed",
      message: "Access denied: AWS account ID not allowed."
    });
  });

  test("should match an assumed role session against the role's ARN and a wildcard", () => {
    // Setup
    const exact = create("", ROLE_ARN);
    const wildcard = create("", `arn:aws:iam::${ACCOUNT_ID}:role/app-*`);
    const caller = { accountId: ACCOUNT_ID, arn: `arn:aws:sts::${ACCOUNT_ID}:assumed-role/app-role/session` };

    // Action
    const exactRefusal = exact.findCallerRefusal(caller);
    const wildcardRefusal = wildcard.findCallerRefusal(caller);

    // Assert
    expect(exactRefusal).toBeNull();
    expect(wildcardRefusal).toBeNull();
  });

  test("should refuse a principal outside the allowed ARNs and name it", () => {
    // Setup
    const awsAuth = create("", ROLE_ARN);

    // Action
    const refusal = awsAuth.findCallerRefusal({
      accountId: ACCOUNT_ID,
      arn: `arn:aws:iam::${ACCOUNT_ID}:role/other-role`
    });

    // Assert
    expect(refusal).toEqual({
      reasonCode: "principal_arn_not_allowed",
      message: `Access denied: AWS principal ARN not allowed. [principal-arn=arn:aws:iam::${ACCOUNT_ID}:role/other-role]`,
      principalArn: `arn:aws:iam::${ACCOUNT_ID}:role/other-role`
    });
  });
});

describe("AwsAuth.findCallerRefusal for an account root principal", () => {
  const ROOT_REFUSAL = {
    reasonCode: "root_principal_not_supported",
    message: "Access denied: AWS account root principals cannot use AWS Auth."
  };

  test.each([
    { binding: "an allowed account", allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: "" },
    { binding: "an account wildcard ARN", allowedAccountIds: "", allowedPrincipalArns: `arn:aws:iam::${ACCOUNT_ID}:*` }
  ])("should refuse root even when it matches $binding", ({ allowedAccountIds, allowedPrincipalArns }) => {
    // Setup
    const awsAuth = create(allowedAccountIds, allowedPrincipalArns);

    // Action
    const refusal = awsAuth.findCallerRefusal({ accountId: ACCOUNT_ID, arn: `arn:aws:iam::${ACCOUNT_ID}:root` });

    // Assert
    expect(refusal).toEqual(ROOT_REFUSAL);
  });

  test("should refuse root for a config stored without a binding", () => {
    // Setup
    const awsAuth = unbound();

    // Action
    const refusal = awsAuth.findCallerRefusal({ accountId: ACCOUNT_ID, arn: `arn:aws:iam::${ACCOUNT_ID}:root` });

    // Assert
    expect(refusal).toEqual(ROOT_REFUSAL);
  });
});
