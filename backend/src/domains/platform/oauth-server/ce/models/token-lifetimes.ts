import { getMinExpiresIn } from "@app/lib/fn";
import { ms } from "@app/lib/ms";

export type TTokenLifetime = string | number;

// The client TTL and the org's session length can both be lowered after a client is saved, so issuance caps rather than
// trusting the stored TTL. Refresh tokens ignore the client TTL (org session length, else the instance's), since they
// exist to outlive access tokens.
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
    orgUserTokenExpiration: string | null;
  }): TokenLifetimes {
    const accessTokenExpiresIn: TTokenLifetime = getMinExpiresIn(instanceAccessTokenLifetime, clientAccessTokenTtl);
    if (!orgUserTokenExpiration) return new TokenLifetimes(accessTokenExpiresIn, instanceRefreshTokenLifetime);

    return new TokenLifetimes(getMinExpiresIn(accessTokenExpiresIn, orgUserTokenExpiration), orgUserTokenExpiration);
  }

  static toSeconds(lifetime: TTokenLifetime): number {
    return typeof lifetime === "number" ? lifetime : Math.floor(ms(lifetime) / 1000);
  }

  get accessTokenExpiresInSeconds(): number {
    return TokenLifetimes.toSeconds(this.accessTokenExpiresIn);
  }
}
