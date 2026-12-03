import { AuthenticationRefusedError, DomainError, RuleViolationError } from "@app/domains/lib/errors";

// The shared Kubernetes helpers refuse with the HTTP layer's errors, which a domain cannot import, so they are told
// apart by name. handleAxiosError names a 401 or 403 from the API server "<prefix>TokenReviewerUnauthorized" or
// "<prefix>TokenReviewerForbidden" and raises those as UnauthorizedError; everything else it raises is a
// BadRequestError. The name is passed on because the HTTP layer sends it as the error field.
export const toDomainError = (helperError: Error): DomainError => {
  const props = { message: helperError.message, name: helperError.name, cause: helperError };
  return helperError.name.endsWith("TokenReviewerUnauthorized") || helperError.name.endsWith("TokenReviewerForbidden")
    ? new AuthenticationRefusedError(props)
    : new RuleViolationError(props);
};

// @app/lib/validator refuses an address with the HTTP layer's BadRequestError, whose default name is "BadRequest".
export const isValidatorRefusal = (error: unknown): error is Error =>
  error instanceof Error && error.name === "BadRequest";
