import { TokenLifetimes } from "./token-lifetimes";

describe("TokenLifetimes.resolve", () => {
  test("should cap the client's access token lifetime at the instance's, and use the instance's refresh lifetime", () => {
    // Action
    const short = TokenLifetimes.resolve({
      instanceAccessTokenLifetime: "1d",
      instanceRefreshTokenLifetime: "90d",
      clientAccessTokenTtl: 600,
      orgUserTokenExpiration: null
    });
    const long = TokenLifetimes.resolve({
      instanceAccessTokenLifetime: "1h",
      instanceRefreshTokenLifetime: "90d",
      clientAccessTokenTtl: 86400,
      orgUserTokenExpiration: null
    });

    // Assert
    expect(short.accessTokenExpiresInSeconds).toBe(600);
    expect(short.refreshTokenExpiresIn).toBe("90d");
    expect(long.accessTokenExpiresInSeconds).toBe(3600);
  });

  // The client TTL and the org's session length can both be lowered after a client is saved.
  test("should cap both lifetimes at the org's session length", () => {
    // Action
    const lifetimes = TokenLifetimes.resolve({
      instanceAccessTokenLifetime: "1d",
      instanceRefreshTokenLifetime: "90d",
      clientAccessTokenTtl: 86400,
      orgUserTokenExpiration: "30m"
    });

    // Assert
    expect(lifetimes.accessTokenExpiresInSeconds).toBe(1800);
    expect(lifetimes.refreshTokenExpiresIn).toBe("30m");
  });

  test("should keep the access token lifetime under an org session length longer than it", () => {
    // Action
    const lifetimes = TokenLifetimes.resolve({
      instanceAccessTokenLifetime: "1d",
      instanceRefreshTokenLifetime: "90d",
      clientAccessTokenTtl: 3600,
      orgUserTokenExpiration: "7d"
    });

    // Assert
    expect(lifetimes.accessTokenExpiresInSeconds).toBe(3600);
    expect(lifetimes.refreshTokenExpiresIn).toBe("7d");
  });
});

describe("TokenLifetimes.toSeconds", () => {
  test("should read a duration string and pass seconds through", () => {
    expect(TokenLifetimes.toSeconds("1d")).toBe(86400);
    expect(TokenLifetimes.toSeconds(42)).toBe(42);
  });
});
