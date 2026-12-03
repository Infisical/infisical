import { RuleViolationError } from "@app/domains/lib/errors";

// @app/lib/validator refuses a URL with the HTTP layer's BadRequestError, which a domain cannot import. It is the
// only error those checks raise on purpose; a lookup that fails is the resolver's own error.
export const isRefusedRequest = (error: unknown): error is Error =>
  error instanceof RuleViolationError || (error instanceof Error && error.name === "BadRequest");
