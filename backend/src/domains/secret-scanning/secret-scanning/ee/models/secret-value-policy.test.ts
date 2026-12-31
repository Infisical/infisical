import { RuleViolationError } from "@app/domains/lib/errors";

import {
  buildSecretValuePolicyConfiguration,
  isPathUnderSecretValuePolicy,
  secretValueRefused
} from "./secret-value-policy";

describe("isPathUnderSecretValuePolicy", () => {
  const paths = [{ projectId: "project-1", secretPath: "/params/**" }];

  test.each([
    { projectId: "project-1", secretPath: "/params/api", expected: true },
    { projectId: "project-1", secretPath: "/secrets", expected: false },
    { projectId: "project-2", secretPath: "/params/api", expected: false }
  ])("should be $expected for $secretPath in $projectId", ({ projectId, secretPath, expected }) => {
    expect(isPathUnderSecretValuePolicy(paths, { projectId, secretPath })).toBe(expected);
  });

  test("should be false when no path is configured", () => {
    expect(isPathUnderSecretValuePolicy(undefined, { projectId: "project-1", secretPath: "/params/api" })).toBe(false);
  });
});

describe("buildSecretValuePolicyConfiguration", () => {
  test("should add a rule with the operator's entropy to the default rules", () => {
    // Action
    const configuration = buildSecretValuePolicyConfiguration(3.7);

    // Assert
    expect(configuration).toContain("useDefault = true");
    expect(configuration).toContain('id = "high-entropy"');
    expect(configuration).toContain("entropy = 3.7");
  });
});

describe("secretValueRefused", () => {
  test("should keep the error name clients match on", () => {
    // Action
    const error = secretValueRefused("API_KEY");

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error.name).toBe("SecretPolicyViolation");
    expect(error.message).toBe(
      "Secret value detected in API_KEY. Please add this instead to the designated secrets path in the project."
    );
  });
});
