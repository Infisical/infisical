import { ExternalSystemError } from "@app/domains/lib/errors";

// A product's resource is paused (an admin turned it off), so a refresh fails for now without ending the sign-in. The
// token endpoint answers `server_error` with a 503 and this message, so the client keeps its tokens and retries later.
export class OauthResourceUnavailableError extends ExternalSystemError {}
