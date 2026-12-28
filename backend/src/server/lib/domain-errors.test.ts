import {
  AuthenticationRefusedError,
  DependencyTimeoutError,
  EntityNotFoundError,
  ExternalSystemError,
  PERMISSION_BOUNDARY_ERROR_NAME,
  PermissionDeniedError,
  QuotaExceededError,
  RateLimitedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import {
  BadRequestError,
  ConflictError,
  DailyQuotaExceededError,
  ForbiddenRequestError,
  GatewayTimeoutError,
  InternalServerError,
  NotFoundError,
  PermissionBoundaryError,
  RateLimitError,
  UnauthorizedError
} from "@app/lib/errors";

import { toHttpError } from "./domain-errors";

describe("toHttpError", () => {
  test("should turn a rule violation into a bad request that keeps its message and details", () => {
    // Setup
    const error = new RuleViolationError({ message: "Plan does not include SCIM", details: { code: "scim" } });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(BadRequestError);
    expect(result).toMatchObject({
      name: "BadRequest",
      message: "Plan does not include SCIM",
      details: { code: "scim" }
    });
  });

  test("should keep a name the domain chose", () => {
    // Setup
    const error = new ExternalSystemError({ name: "LicenseServerError", message: "Billing service error" });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(InternalServerError);
    expect(result.name).toBe("LicenseServerError");
  });

  test("should answer a refused privilege change as a permission boundary error with its missing permissions", () => {
    // Setup
    const details = { missingPermissions: [{ action: "delete", subject: "identity" }] };
    const error = new PermissionDeniedError({ name: PERMISSION_BOUNDARY_ERROR_NAME, message: "Refused", details });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(PermissionBoundaryError);
    expect(result).toMatchObject({ name: "PermissionBoundaryError", message: "Refused", details });
  });

  test("should answer any other permission refusal as forbidden", () => {
    // Setup
    const error = new PermissionDeniedError({
      denial: { action: "read", subject: "secrets", matchedRules: [] }
    });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(ForbiddenRequestError);
    expect(result).not.toBeInstanceOf(PermissionBoundaryError);
  });

  test("should turn a missing entity into a not found error", () => {
    // Setup
    const error = new EntityNotFoundError({ message: "Organization with ID 'o1' not found" });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(NotFoundError);
    expect(result).toMatchObject({ name: "NotFound", message: "Organization with ID 'o1' not found" });
  });

  test("should turn a state conflict into a conflict error", () => {
    // Setup
    const error = new StateConflictError({ message: "The staged encryption key is 'a', not 'b'." });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(ConflictError);
    expect(result).toMatchObject({ name: "Conflict", message: "The staged encryption key is 'a', not 'b'." });
  });

  test("should turn a refused authentication into an unauthorized error that keeps its name and message", () => {
    // Setup
    const error = new AuthenticationRefusedError({ name: "InvalidToken", message: "Session has expired" });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(UnauthorizedError);
    expect(result).toMatchObject({ name: "InvalidToken", message: "Session has expired" });
  });

  test("should send the HTTP class's name when the domain error has none", () => {
    // Setup
    const errors = [
      new AuthenticationRefusedError({ message: "Account is locked" }),
      new PermissionDeniedError({ message: "User not member of organization" }),
      new RuleViolationError({ message: "Invalid token" }),
      new DependencyTimeoutError({ message: "Refreshing your session took too long. Try again." })
    ];

    // Action
    const results = errors.map((error) => toHttpError(error));

    // Assert
    expect(results.map((result) => result.constructor)).toEqual([
      UnauthorizedError,
      ForbiddenRequestError,
      BadRequestError,
      GatewayTimeoutError
    ]);
    expect(results.map((result) => result.name)).toEqual([
      new UnauthorizedError({}).name,
      new ForbiddenRequestError({}).name,
      new BadRequestError({}).name,
      new GatewayTimeoutError({}).name
    ]);
    expect(results.map((result) => result.name)).not.toContain("AuthenticationRefusedError");
  });

  test("should turn a used up quota into the 429 named DailyQuotaExceeded, keeping its message", () => {
    // Setup
    const error = new QuotaExceededError({ message: "Daily invite limit reached", name: "SomethingElse" });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(DailyQuotaExceededError);
    expect(result).toMatchObject({ name: "DailyQuotaExceeded", message: "Daily invite limit reached" });
  });

  test("should turn a rate limit refusal into the 429 named RateLimitExceeded, keeping its message", () => {
    // Setup
    const error = new RateLimitedError({
      message: "Failed to acquire lock: rate limit exceeded",
      name: "SomethingElse"
    });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBeInstanceOf(RateLimitError);
    expect(result).toMatchObject({ name: "RateLimitExceeded", message: "Failed to acquire lock: rate limit exceeded" });
  });

  test("should keep a refused authentication's details on the domain error for the caller that catches it", () => {
    // Setup
    const details = { reasonCode: "invalid_client_secret", identityId: "i", orgId: "o", identityName: "n" };
    const error = new AuthenticationRefusedError({ message: "Invalid credentials", details });

    // Action
    const result = toHttpError(error);

    // Assert
    expect(error.details).toEqual(details);
    expect(result).toBeInstanceOf(UnauthorizedError);
    expect(result).toMatchObject({ name: "UnauthorizedError", message: "Invalid credentials" });
  });

  test("should return an error that is not a domain error unchanged", () => {
    // Setup
    const error = new Error("boom");

    // Action
    const result = toHttpError(error);

    // Assert
    expect(result).toBe(error);
  });
});
