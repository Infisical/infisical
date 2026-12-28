import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
// The shared Kubernetes helpers and the gateway tunnel throw these, which is what the classifiers are for.
// eslint-disable-next-line no-restricted-imports
import { BadRequestError, UnauthorizedError } from "@app/lib/errors";

import { isKnownKubernetesError, isProbePassThrough, toDomainError } from "./errors";

describe("toDomainError", () => {
  test("should turn a reviewer 401 or 403 into an authentication refusal and keep its name", () => {
    // Setup
    const unauthorized = new UnauthorizedError({
      name: "KubernetesApiServerTokenReviewerUnauthorized",
      message: "invalid reviewer"
    });
    const forbidden = new UnauthorizedError({ name: "GatewayProxyTokenReviewerForbidden", message: "no rbac" });

    // Action
    const fromUnauthorized = toDomainError(unauthorized);
    const fromForbidden = toDomainError(forbidden);

    // Assert
    expect(fromUnauthorized).toBeInstanceOf(AuthenticationRefusedError);
    expect(fromUnauthorized).toMatchObject({
      name: "KubernetesApiServerTokenReviewerUnauthorized",
      message: "invalid reviewer"
    });
    expect(fromForbidden).toBeInstanceOf(AuthenticationRefusedError);
    expect(fromForbidden.name).toBe("GatewayProxyTokenReviewerForbidden");
  });

  test("should turn any other helper error into a rule violation and keep its name", () => {
    // Setup
    const helperError = new BadRequestError({ name: "KubernetesHostConnectionError", message: "unreachable" });

    // Action
    const converted = toDomainError(helperError);

    // Assert
    expect(converted).toBeInstanceOf(RuleViolationError);
    expect(converted).toMatchObject({ name: "KubernetesHostConnectionError", message: "unreachable" });
  });
});

describe("isKnownKubernetesError", () => {
  test("should pass through the HTTP layer's errors and the domain's 400s, 401s and 404s, and nothing else", () => {
    // Setup
    const known = [
      new BadRequestError({ message: "bad" }),
      new RuleViolationError({ message: "rule" }),
      new EntityNotFoundError({ message: "missing" }),
      new AuthenticationRefusedError({ message: "refused" })
    ];

    // Action
    const results = known.map(isKnownKubernetesError);
    const unknown = isKnownKubernetesError(new Error("socket hang up"));

    // Assert
    expect(results).toEqual([true, true, true, true]);
    expect(unknown).toBe(false);
  });
});

describe("isProbePassThrough", () => {
  test("should pass through a 400 from either layer but not a missing gateway or a plain error", () => {
    // Setup
    const ruleViolation = new RuleViolationError({ message: "rule" });
    const httpBadRequest = new BadRequestError({ message: "Local IPs not allowed as URL" });
    const missingGateway = new EntityNotFoundError({ message: "gateway gone" });

    // Action
    const results = [ruleViolation, httpBadRequest, missingGateway, new Error("boom")].map(isProbePassThrough);

    // Assert
    expect(results).toEqual([true, true, false, false]);
  });
});
