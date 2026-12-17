import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";

import { BadRequestError, ForbiddenRequestError, InternalServerError, NotFoundError, UnauthorizedError } from "./index";

// During the move to src/domains each failure has a domain class and an HTTP class; these match both. Outside
// domains `instanceof <HttpClass>` already matches the domain error, so you mostly need these inside.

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

// HTTP classes wrap on `error`, domain errors on `cause`.
export const causeOf = (error: unknown): unknown => {
  if (typeof error !== "object" || error === null) return undefined;
  if ("error" in error && error.error !== undefined) return error.error;
  return "cause" in error ? error.cause : undefined;
};
