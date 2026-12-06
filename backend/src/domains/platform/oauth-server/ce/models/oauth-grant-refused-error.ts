import { RuleViolationError } from "@app/domains/lib/errors";

// The RFC 6749 section 5.2 error codes (and `invalid_target` from RFC 8693 section 2.2.2) a refused grant can answer
// with. `server_error` is absent on purpose: a refusal is never a fault of the server.
export enum OauthGrantRefusalCode {
  InvalidRequest = "invalid_request",
  InvalidClient = "invalid_client",
  InvalidGrant = "invalid_grant",
  UnauthorizedClient = "unauthorized_client",
  InvalidScope = "invalid_scope",
  InvalidTarget = "invalid_target"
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
