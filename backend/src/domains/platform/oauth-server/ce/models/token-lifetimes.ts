import { getMinExpiresIn } from "@app/lib/fn";
import { ms } from "@app/lib/ms";

export type TTokenLifetime = string | number;

// How long the tokens of one grant stay valid. Writes reject a client TTL above the instance's access token lifetime,
// but both it and the org's session length can be lowered after the fact, so issuance still caps rather than trusting
// the stored value. Refresh tokens follow the org alone, since they exist to outlive individual access tokens.
export class TokenLifetimes {
  private constructor(
    readonly accessTokenExpiresIn: TTokenLifetime,
    readonly refreshTokenExpiresIn: TTokenLifetime
  ) {}

  static resolve({
    instanceAccessTokenLifetime,
    instanceRefreshTokenLifetime,
    clientAccessTokenTtl,
    orgUserTokenExpiration
  }: {
    instanceAccessTokenLifetime: string;
    instanceRefreshTokenLifetime: string;
    clientAccessTokenTtl: number;
    // The org's own session lifetime, null when it has none.
    orgUserTokenExpiration: string | null;
  }): TokenLifetimes {
    const accessTokenExpiresIn: TTokenLifetime = getMinExpiresIn(instanceAccessTokenLifetime, clientAccessTokenTtl);
    if (!orgUserTokenExpiration) return new TokenLifetimes(accessTokenExpiresIn, instanceRefreshTokenLifetime);

    return new TokenLifetimes(getMinExpiresIn(accessTokenExpiresIn, orgUserTokenExpiration), orgUserTokenExpiration);
  }

  static toSeconds(lifetime: TTokenLifetime): number {
    return typeof lifetime === "number" ? lifetime : Math.floor(ms(lifetime) / 1000);
  }

  // What the token response's expires_in reports.
  get accessTokenExpiresInSeconds(): number {
    return TokenLifetimes.toSeconds(this.accessTokenExpiresIn);
  }
}
