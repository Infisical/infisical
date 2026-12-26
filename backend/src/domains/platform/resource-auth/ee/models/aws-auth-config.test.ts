import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { AwsAuthConfig } from "./aws-auth-config";

const context = { resourceId: "gw-1", orgId: "org-1" };
const caller = { account: "123456789012", arn: "arn:aws:sts::123456789012:assumed-role/my-role/session-1" };

const refusal = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    return error as AuthenticationRefusedError;
  }
  throw new Error("expected a refusal");
};

describe("AwsAuthConfig.assertCallerAllowed", () => {
  test("should allow a caller matching both allowlists", () => {
    // Setup
    const config = AwsAuthConfig.create({
      allowedAccountIds: "111111111111, 123456789012",
      allowedPrincipalArns: "arn:aws:iam::123456789012:role/my-role"
    });

    // Action
    const act = () => config.assertCallerAllowed(caller, context);

    // Assert
    expect(act).not.toThrow();
  });

  test("should allow a wildcard principal pattern", () => {
    // Setup
    const config = AwsAuthConfig.create({
      allowedAccountIds: "",
      allowedPrincipalArns: "arn:aws:iam::123456789012:role/*"
    });

    // Action
    const act = () => config.assertCallerAllowed(caller, context);

    // Assert
    expect(act).not.toThrow();
  });

  test("should refuse a config with no allowlist", () => {
    // Setup
    const config = AwsAuthConfig.create({ allowedAccountIds: " ", allowedPrincipalArns: "" });

    // Action
    const error = refusal(() => config.assertCallerAllowed(caller, context));

    // Assert
    expect(error).toBeInstanceOf(AuthenticationRefusedError);
    expect(error.message).toBe("Access denied: AWS auth method has no allowlist configured.");
    expect(error.details).toEqual({ reasonCode: "no_allowlist_configured", ...context });
  });

  test("should refuse an account that is not allowed", () => {
    // Setup
    const config = AwsAuthConfig.create({ allowedAccountIds: "111111111111", allowedPrincipalArns: "" });

    // Action
    const error = refusal(() => config.assertCallerAllowed(caller, context));

    // Assert
    expect(error.message).toBe("Access denied: AWS account ID not allowed.");
    expect(error.details).toEqual({
      reasonCode: "account_id_not_allowed",
      accountId: caller.account,
      principalArn: caller.arn,
      ...context
    });
  });

  test("should refuse a principal that is not allowed and name the normalized ARN", () => {
    // Setup
    const config = AwsAuthConfig.create({
      allowedAccountIds: "",
      allowedPrincipalArns: "arn:aws:iam::123456789012:role/other"
    });

    // Action
    const error = refusal(() => config.assertCallerAllowed(caller, context));

    // Assert
    expect(error.message).toBe(
      "Access denied: AWS principal ARN not allowed. [principal-arn=arn:aws:sts::123456789012:assumed-role/my-role]"
    );
    expect(error.details).toMatchObject({ reasonCode: "principal_arn_not_allowed", accountId: caller.account });
  });

  test.each([
    { allowedAccountIds: "123456789012", allowedPrincipalArns: "" },
    { allowedAccountIds: "", allowedPrincipalArns: "arn:aws:iam::123456789012:*" }
  ])("should refuse an account root principal that matches the allowlist: %o", (allowlist) => {
    // Setup
    const config = AwsAuthConfig.create(allowlist);
    const root = { account: "123456789012", arn: "arn:aws:iam::123456789012:root" };

    // Action
    const error = refusal(() => config.assertCallerAllowed(root, context));

    // Assert
    expect(error).toBeInstanceOf(AuthenticationRefusedError);
    expect(error.message).toBe("Access denied: AWS account root principals cannot use AWS Auth.");
    expect(error.details).toEqual({ reasonCode: "root_principal_not_supported", accountId: root.account, ...context });
  });
});
