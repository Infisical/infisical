import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { validateIamIdentity, validateIdTokenIdentity } from "@app/lib/credential-checks/gcp";
import { crypto } from "@app/lib/crypto";
import { logger } from "@app/lib/logger";

import { LoginFailureReason } from "../../../ce/models/auth-method";
import { TGcpIdentity, TGcpTokenClient, TLoginErrorContext } from "../../services/dependencies";
import { assertIamTokenLifetime, IamTokenLifetimeProblem } from "./helpers";

const IAM_LIFETIME_MESSAGE: Record<IamTokenLifetimeProblem, string> = {
  [IamTokenLifetimeProblem.MissingExpiry]: "carries no expiry",
  [IamTokenLifetimeProblem.Expired]: "has already expired",
  [IamTokenLifetimeProblem.LifetimeTooLong]: "expires more than 12 hours from now"
};

// The validators refuse a token with the HTTP layer's UnauthorizedError, which a domain cannot import, and fail with
// anything else when the call to Google fails. Its default name is how the two are told apart.
const isTokenRejection = (error: unknown) => error instanceof Error && error.name === "UnauthorizedError";

export class GcpTokenClient implements TGcpTokenClient {
  // eslint-disable-next-line class-methods-use-this
  async verify({
    type,
    jwt,
    audience,
    errorContext
  }: {
    type: "gce" | "iam";
    jwt: string;
    audience: string;
    errorContext: TLoginErrorContext;
  }): Promise<TGcpIdentity> {
    // A token that does not even parse is the caller's mistake, not a verification outcome.
    const unverifiedPayload = crypto.jwt().decode(jwt) as { email?: string; aud?: string | string[] } | null;
    if (!unverifiedPayload) {
      throw new AuthenticationRefusedError({
        message: "Access denied: the GCP token could not be parsed as a JWT.",
        details: { reasonCode: LoginFailureReason.GcpMalformedToken, ...errorContext }
      });
    }

    // A metadata token requested with format=standard carries no email, so there is no service account to match.
    // Reading an unverified claim is safe here because it only decides which refusal to report; the signature is
    // still checked below.
    if (type === "gce" && !unverifiedPayload.email) {
      throw new AuthenticationRefusedError({
        message:
          "Access denied: the GCP identity token carries no service account email. Request it with format=full rather than format=standard.",
        details: { reasonCode: LoginFailureReason.GcpMissingEmailClaim, ...errorContext }
      });
    }

    // Checked here rather than left to the validators: google-auth-library reports a wrong audience, a bad signature
    // and an expired token as one indistinguishable failure. The signature is still verified below, so an attacker
    // gains nothing by putting the right audience on a forged token.
    const claimedAudience = unverifiedPayload.aud;
    const audienceMatches = Array.isArray(claimedAudience)
      ? claimedAudience.includes(audience)
      : claimedAudience === audience;
    if (!audienceMatches) {
      throw new AuthenticationRefusedError({
        message: `Access denied: the GCP token was issued for a different audience. Request it with this gateway's ID (${audience}) as the audience.`,
        details: { reasonCode: LoginFailureReason.GcpTokenAudienceRejected, ...errorContext }
      });
    }

    let identity: TGcpIdentity;
    try {
      identity =
        type === "gce"
          ? await validateIdTokenIdentity({ audience, jwt })
          : await validateIamIdentity({ audience, jwt });
    } catch (err) {
      logger.error(err, `Resource GCP Auth Login: token verification failed [resourceId=${errorContext.resourceId}]`);

      const tokenRejected = isTokenRejection(err);
      throw new AuthenticationRefusedError({
        message: tokenRejected
          ? "Access denied: the GCP token was rejected. Its signature did not verify against Google's signing keys, it has expired, or its service account identifier is not one Google issues."
          : "Access denied: the GCP token could not be checked because Google's signing key endpoint could not be reached. Retry shortly.",
        details: {
          reasonCode: tokenRejected
            ? LoginFailureReason.GcpTokenRejected
            : LoginFailureReason.GcpTokenVerificationFailed,
          ...errorContext
        }
      });
    }

    if (type === "iam") {
      const payload = crypto.jwt().decode(jwt) as { exp?: number } | null;
      const lifetimeProblem = assertIamTokenLifetime(payload, Math.floor(Date.now() / 1000));
      if (lifetimeProblem) {
        throw new AuthenticationRefusedError({
          message: `Access denied: the signed GCP service account token ${IAM_LIFETIME_MESSAGE[lifetimeProblem]}. It must carry an expiry no more than 12 hours ahead.`,
          details: { reasonCode: LoginFailureReason.GcpTokenLifetimeRejected, ...errorContext }
        });
      }
    }

    return identity;
  }
}
