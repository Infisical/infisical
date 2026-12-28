import { RuleViolationError } from "@app/domains/lib/errors";

// The RFC 6749 section 5.2 error codes a refused grant answers with. `invalid_request` is absent because a plain
// `RuleViolationError` already answers it, and `server_error` because a refusal is never a fault of the server.
export enum OauthGrantRefusalCode {
  InvalidClient = "invalid_client",
  InvalidGrant = "invalid_grant",
  UnauthorizedClient = "unauthorized_client"
}

// A refusal whose OAuth error code is not the one its class implies (a bad redirect URI is `invalid_grant`, where a
// plain rule violation answers `invalid_request`). The token endpoint's error mapping reads `code`; any other caller
// sees an ordinary 400 with the same message.
export class OauthGrantRefusedError extends RuleViolationError {
  constructor(
    readonly code: OauthGrantRefusalCode,
    message: string
  ) {
    super({ message });
  }
}
