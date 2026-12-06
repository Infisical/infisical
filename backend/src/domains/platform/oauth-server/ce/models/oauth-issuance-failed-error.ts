import { ExternalSystemError } from "@app/domains/lib/errors";

// The token endpoint could not issue a token for a reason the caller can do nothing about but the message explains (an
// org misconfiguration, an identity provider that cannot be reached). It answers `server_error` with this message,
// where any other fault gets a generic one, since its message was written for a different audience.
export class OauthIssuanceFailedError extends ExternalSystemError {}
