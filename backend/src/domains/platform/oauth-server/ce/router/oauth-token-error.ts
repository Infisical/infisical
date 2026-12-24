import jwt from "jsonwebtoken";

import { AuthenticationRefusedError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { OauthGrantType } from "@app/lib/auth/oauth";

import { OauthGrantRefusalCode, OauthGrantRefusedError } from "../models/oauth-grant-refused-error";
import { OauthIssuanceFailedError } from "../models/oauth-issuance-failed-error";
import { OauthResourceUnavailableError } from "../models/oauth-resource-unavailable-error";

// The token endpoint answers in the shape RFC 6749 section 5.2 defines, extended by `invalid_target` from RFC 8693
// section 2.2.2. Generic OAuth client libraries branch on the `error` code, so the house envelope
// (`{ statusCode, message, error: "UnauthorizedError" }`) leaves them unable to tell "rotate the client secret" from
// "re-authenticate the user" from "retry later". It is the only endpoint that does this.
export enum OauthTokenErrorCode {
  InvalidRequest = "invalid_request",
  InvalidClient = "invalid_client",
  InvalidGrant = "invalid_grant",
  UnauthorizedClient = "unauthorized_client",
  UnsupportedGrantType = "unsupported_grant_type",
  InvalidScope = "invalid_scope",
  InvalidTarget = "invalid_target",
  ServerError = "server_error"
}

// RFC 6749 section 5.2 puts every code at 400 and allows 401 for `invalid_client` alone. `server_error` is not in that
// list (it belongs to the authorization endpoint), but 500 is what tells a client to retry rather than rewrite.
const STATUS_CODE_BY_ERROR_CODE: Record<OauthTokenErrorCode, number> = {
  [OauthTokenErrorCode.InvalidRequest]: 400,
  [OauthTokenErrorCode.InvalidClient]: 401,
  [OauthTokenErrorCode.InvalidGrant]: 400,
  [OauthTokenErrorCode.UnauthorizedClient]: 400,
  [OauthTokenErrorCode.UnsupportedGrantType]: 400,
  [OauthTokenErrorCode.InvalidScope]: 400,
  [OauthTokenErrorCode.InvalidTarget]: 400,
  [OauthTokenErrorCode.ServerError]: 500
};

// RFC 6749 section 5.2 allows only printable ASCII without `"` or `\`, so normalise here rather than at every throw
// site. The cap is for schema failures, whose issue list is otherwise unbounded.
const MAX_ERROR_DESCRIPTION_LENGTH = 512;
const DISALLOWED_DESCRIPTION_CHARS = /[^\x20-\x21\x23-\x5B\x5D-\x7E]/g;

export const toErrorDescription = (message: string) =>
  message
    .replace(/["\\]/g, "'")
    .replace(DISALLOWED_DESCRIPTION_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_DESCRIPTION_LENGTH);

export class OauthTokenError extends Error {
  name: string;

  oauthErrorCode: OauthTokenErrorCode;

  statusCode: number;

  error: unknown;

  constructor({
    code,
    message,
    error,
    statusCode
  }: {
    code: OauthTokenErrorCode;
    message: string;
    error?: unknown;
    statusCode?: number;
  }) {
    super(message);
    this.name = "OauthTokenError";
    this.oauthErrorCode = code;
    this.statusCode = statusCode ?? STATUS_CODE_BY_ERROR_CODE[code];
    this.error = error;
  }
}

const CODE_BY_REFUSAL: Record<OauthGrantRefusalCode, OauthTokenErrorCode> = {
  [OauthGrantRefusalCode.InvalidClient]: OauthTokenErrorCode.InvalidClient,
  [OauthGrantRefusalCode.InvalidGrant]: OauthTokenErrorCode.InvalidGrant,
  [OauthGrantRefusalCode.UnauthorizedClient]: OauthTokenErrorCode.UnauthorizedClient
};

// RFC 8693 section 2.2.2 overrides RFC 6749 for token exchange: a `subject_token` "invalid for any reason, or
// unacceptable based on policy" MUST be answered with `invalid_request`, where the same failure on the redirect and
// refresh grants is `invalid_grant`. So a rejected grant's code depends on the grant.
const REJECTED_GRANT_CODE_BY_GRANT_TYPE: Record<OauthGrantType, OauthTokenErrorCode> = {
  [OauthGrantType.AuthorizationCode]: OauthTokenErrorCode.InvalidGrant,
  [OauthGrantType.RefreshToken]: OauthTokenErrorCode.InvalidGrant,
  [OauthGrantType.TokenExchange]: OauthTokenErrorCode.InvalidRequest
};

// Keys off the error class, never the message text. `AuthenticationRefusedError` and `PermissionDeniedError` both mean
// a grant we won't act on, so they take the grant's code: the exchange's membership checks raise the first and the
// org's sign-in policy and permission check the second, so mapping only one would 500 half of them. Anything unknown
// is a bug or outage and gets a generic `server_error`, since its message could carry internals.
export const toOauthTokenError = (error: unknown, grantType?: OauthGrantType): OauthTokenError => {
  if (error instanceof OauthTokenError) return error;

  const rejectedGrantCode = grantType ? REJECTED_GRANT_CODE_BY_GRANT_TYPE[grantType] : OauthTokenErrorCode.InvalidGrant;

  if (error instanceof AuthenticationRefusedError || error instanceof PermissionDeniedError) {
    return new OauthTokenError({ code: rejectedGrantCode, message: error.message, error });
  }

  if (error instanceof jwt.JsonWebTokenError) {
    return new OauthTokenError({
      code: rejectedGrantCode,
      message: "The token presented with this grant is expired or invalid. Obtain a new one.",
      error
    });
  }

  if (error instanceof OauthGrantRefusedError) {
    return new OauthTokenError({ code: CODE_BY_REFUSAL[error.code], message: error.message, error });
  }

  if (error instanceof RuleViolationError) {
    return new OauthTokenError({ code: OauthTokenErrorCode.InvalidRequest, message: error.message, error });
  }

  if (error instanceof OauthResourceUnavailableError) {
    return new OauthTokenError({
      code: OauthTokenErrorCode.ServerError,
      message: error.message,
      error,
      statusCode: 503
    });
  }

  if (error instanceof OauthIssuanceFailedError) {
    return new OauthTokenError({ code: OauthTokenErrorCode.ServerError, message: error.message, error });
  }

  return new OauthTokenError({
    code: OauthTokenErrorCode.ServerError,
    message: "The authorization server could not complete the token request.",
    error
  });
};
