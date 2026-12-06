import {
  AuthenticationRefusedError,
  DependencyTimeoutError,
  DomainError,
  EntityNotFoundError,
  PermissionDeniedError,
  QuotaExceededError,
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
  UnauthorizedError
} from "@app/lib/errors";

// Keeps a name the domain chose; otherwise the HTTP class's name is sent.
export const toHttpError = (error: Error): Error => {
  if (!(error instanceof DomainError)) return error;

  const props = {
    message: error.message,
    name: error.hasDefaultName ? undefined : error.name,
    error
  };
  if (error instanceof RuleViolationError) return new BadRequestError({ ...props, details: error.details });
  if (error instanceof EntityNotFoundError) return new NotFoundError(props);
  if (error instanceof StateConflictError) return new ConflictError(props);
  if (error instanceof AuthenticationRefusedError) return new UnauthorizedError(props);
  if (error instanceof DependencyTimeoutError) return new GatewayTimeoutError(props);
  // Answered as a 429 named DailyQuotaExceeded, whatever name the domain gave it.
  if (error instanceof QuotaExceededError) return new DailyQuotaExceededError({ message: error.message });
  // Same body as a CASL denial: error "PermissionDenied", the refused action and subject, and the matched rules.
  if (error instanceof PermissionDeniedError && error.isBoundaryRefusal)
    return new PermissionBoundaryError({ ...props, details: error.details });
  if (error instanceof PermissionDeniedError) return new ForbiddenRequestError({ ...props, details: error.details });
  return new InternalServerError(props);
};
