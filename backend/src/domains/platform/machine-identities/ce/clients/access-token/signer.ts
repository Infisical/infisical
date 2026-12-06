import { crypto } from "@app/lib/crypto";
import { TIdentityAccessTokenJwtPayload } from "@app/services/identity-access-token/identity-access-token-types";

import { AccessTokenClaims } from "../../models/access-token-claims";
import { TAccessTokenSigner } from "../../services/dependencies";

export class AccessTokenSigner implements TAccessTokenSigner {
  constructor(private readonly authSecret: string) {}

  sign(claims: AccessTokenClaims, ttlSeconds: number): string {
    return crypto.jwt().sign(claims.toJwtPayload(), this.authSecret, {
      jwtid: claims.identityAccessTokenId,
      expiresIn: ttlSeconds
    });
  }

  verify(accessToken: string): TIdentityAccessTokenJwtPayload {
    return crypto.jwt().verify(accessToken, this.authSecret) as TIdentityAccessTokenJwtPayload;
  }
}
