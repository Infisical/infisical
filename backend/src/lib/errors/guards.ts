import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";

import { BadRequestError, ForbiddenRequestError, InternalServerError, NotFoundError, UnauthorizedError } from "./index";

// One kind of failure has two classes while code moves into src/domains: a domain throws the domain error, code
// outside still throws the HTTP class. A caller that sits between the two asks these, so it treats both alike.

export const isBadRequestError = (error: unknown): error is BadRequestError | RuleViolationError =>
  error instanceof BadRequestError || error instanceof RuleViolationError;

export const isNotFoundError = (error: unknown): error is NotFoundError | EntityNotFoundError =>
  error instanceof NotFoundError || error instanceof EntityNotFoundError;

export const isForbiddenError = (error: unknown): error is ForbiddenRequestError | PermissionDeniedError =>
  error instanceof ForbiddenRequestError || error instanceof PermissionDeniedError;

export const isUnauthorizedError = (error: unknown): error is UnauthorizedError | AuthenticationRefusedError =>
  error instanceof UnauthorizedError || error instanceof AuthenticationRefusedError;

export const isInternalServerError = (error: unknown): error is InternalServerError | ExternalSystemError =>
  error instanceof InternalServerError || error instanceof ExternalSystemError;

// What the failure wraps: `error` on an HTTP class, `cause` on a domain error.
export const causeOf = (error: unknown): unknown => {
  if (typeof error !== "object" || error === null) return undefined;
  if ("error" in error && error.error !== undefined) return error.error;
  return "cause" in error ? error.cause : undefined;
};
