import { AuthenticationRefusedError, DomainError, RuleViolationError } from "@app/domains/lib/errors";
import { isKnownError } from "@app/lib/credential-checks/kubernetes";

// The shared Kubernetes helpers refuse with the HTTP layer's errors, which a domain cannot import, so they are told
// apart by name. handleAxiosError names a 401 or 403 from the API server "<prefix>TokenReviewerUnauthorized" or
// "<prefix>TokenReviewerForbidden" and raises those as UnauthorizedError; everything else it raises is a
// BadRequestError. The name is kept because the HTTP layer sends it as the error field.
export const toDomainError = (helperError: Error): DomainError => {
  const props = { message: helperError.message, name: helperError.name, cause: helperError };
  return helperError.name.endsWith("TokenReviewerUnauthorized") || helperError.name.endsWith("TokenReviewerForbidden")
    ? new AuthenticationRefusedError(props)
    : new RuleViolationError(props);
};

// What a Kubernetes login passes through unwrapped, as legacy did: its own 400s, 401s and 404s, and the HTTP layer's
// from the shared helpers and the gateway tunnel. Anything else becomes a KubernetesAuthLoginError.
export const isKnownKubernetesError = (error: unknown): boolean =>
  isKnownError(error) || error instanceof AuthenticationRefusedError;

// What a connectivity probe passes through unwrapped: a 400, whether this domain's or the HTTP layer's (the gateway
// tunnel's failures and the outbound address refusal). A missing gateway is wrapped as a connection error, as legacy
// did with its NotFoundError.
export const isProbePassThrough = (error: unknown): boolean =>
  error instanceof RuleViolationError || (!(error instanceof DomainError) && isKnownError(error));
