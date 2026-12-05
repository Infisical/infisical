import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import type { AuthModeAccountRecoveryTokenPayload } from "@app/services/auth/auth-type";

const bearerTokenOf = (authorization?: string): string => {
  if (!authorization) {
    throw new AuthenticationRefusedError({ message: "Missing Authorization Header in the request header." });
  }
  const [authTokenType, authTokenValue] = authorization.split(" ", 2) as [string, string];
  if (!authTokenType) {
    throw new AuthenticationRefusedError({ message: "Missing Authorization Header in the request header." });
  }
  if (authTokenType.toLowerCase() !== "bearer") {
    throw new AuthenticationRefusedError({
      message: `The provided authentication type '${authTokenType}' is not supported.`
    });
  }
  if (!authTokenValue) {
    throw new AuthenticationRefusedError({ message: "Missing Authorization Body in the request header" });
  }
  return authTokenValue;
};

// The token a verified recovery email is exchanged for. An invalid signature or an expired token throws the JWT
// library's own error, which the HTTP layer answers as a 401.
export const verifyRecoveryToken = (authorization: string | undefined, authSecret: string) => {
  const decodedToken = crypto
    .jwt()
    .verify(bearerTokenOf(authorization), authSecret) as AuthModeAccountRecoveryTokenPayload;

  if (decodedToken.authTokenType !== AuthTokenType.ACCOUNT_RECOVERY_TOKEN) {
    throw new AuthenticationRefusedError({ message: "The provided authentication token type is not supported." });
  }

  return decodedToken;
};
