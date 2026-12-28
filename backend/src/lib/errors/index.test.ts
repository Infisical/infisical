import {
  AuthenticationRefusedError,
  DependencyTimeoutError,
  EntityNotFoundError,
  ExternalSystemError,
  PERMISSION_BOUNDARY_ERROR_NAME,
  PermissionDeniedError,
  QuotaExceededError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { toHttpError } from "@app/server/lib/domain-errors";

import {
  BadRequestError,
  ConflictError,
  DailyQuotaExceededError,
  ForbiddenRequestError,
  GatewayTimeoutError,
  GatewayTransportError,
  InternalServerError,
  NotFoundError,
  PermissionBoundaryError,
  UnauthorizedError
} from "./index";

const domainErrors = {
  ruleViolation: new RuleViolationError({ message: "rule" }),
  entityNotFound: new EntityNotFoundError({ message: "missing" }),
  stateConflict: new StateConflictError({ message: "conflict" }),
  authenticationRefused: new AuthenticationRefusedError({ message: "refused" }),
  dependencyTimeout: new DependencyTimeoutError({ message: "timeout" }),
  externalSystem: new ExternalSystemError({ message: "external" }),
  quotaExceeded: new QuotaExceededError({ message: "quota" }),
  permissionDenied: new PermissionDeniedError({ message: "denied" }),
  boundaryRefusal: new PermissionDeniedError({ message: "boundary", name: PERMISSION_BOUNDARY_ERROR_NAME })
};

const legacyClasses = {
  BadRequestError,
  GatewayTransportError,
  NotFoundError,
  ConflictError,
  UnauthorizedError,
  ForbiddenRequestError,
  PermissionBoundaryError,
  GatewayTimeoutError,
  DailyQuotaExceededError,
  InternalServerError
};

describe("legacy error classes and domain errors", () => {
  test("a legacy catch sees the domain errors the HTTP boundary answers as that class", () => {
    expect(domainErrors.ruleViolation instanceof BadRequestError).toBe(true);
    expect(domainErrors.entityNotFound instanceof NotFoundError).toBe(true);
    expect(domainErrors.stateConflict instanceof ConflictError).toBe(true);
    expect(domainErrors.authenticationRefused instanceof UnauthorizedError).toBe(true);
    expect(domainErrors.dependencyTimeout instanceof GatewayTimeoutError).toBe(true);
    expect(domainErrors.externalSystem instanceof InternalServerError).toBe(true);
    expect(domainErrors.quotaExceeded instanceof DailyQuotaExceededError).toBe(true);
    expect(domainErrors.permissionDenied instanceof ForbiddenRequestError).toBe(true);
    expect(domainErrors.boundaryRefusal instanceof PermissionBoundaryError).toBe(true);
    expect(domainErrors.boundaryRefusal instanceof ForbiddenRequestError).toBe(true);
  });

  test("a subclass never matches a domain error", () => {
    expect(domainErrors.ruleViolation instanceof GatewayTransportError).toBe(false);
    expect(domainErrors.permissionDenied instanceof PermissionBoundaryError).toBe(false);
  });

  test("a domain error matches no other legacy class", () => {
    expect(domainErrors.ruleViolation instanceof NotFoundError).toBe(false);
    expect(domainErrors.entityNotFound instanceof BadRequestError).toBe(false);
    expect(domainErrors.dependencyTimeout instanceof InternalServerError).toBe(false);
  });

  test.each(Object.entries(domainErrors))(
    "%s matches exactly the legacy classes toHttpError answers it as",
    (_, domainError) => {
      const httpError = toHttpError(domainError);
      Object.values(legacyClasses).forEach((legacyClass) => {
        expect(domainError instanceof legacyClass).toBe(httpError instanceof legacyClass);
      });
    }
  );

  test("legacy errors and unrelated values keep ordinary instanceof", () => {
    expect(new BadRequestError({ message: "x" }) instanceof BadRequestError).toBe(true);
    expect(new GatewayTransportError({ message: "x" }) instanceof BadRequestError).toBe(true);
    expect(new BadRequestError({ message: "x" }) instanceof GatewayTransportError).toBe(false);
    expect(new NotFoundError({ message: "x" }) instanceof BadRequestError).toBe(false);
    expect(new Error("x") instanceof BadRequestError).toBe(false);
    expect((null as unknown) instanceof BadRequestError).toBe(false);
  });
});
