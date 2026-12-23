import * as x509 from "@peculiar/x509";
import jwt from "jsonwebtoken";

import { IdentityAuthMethod } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto";
import { IPType } from "@app/lib/ip";
import { logger } from "@app/lib/logger";

import { AccessTokenSigner } from "../../clients/access-token/signer";
import { RevocationCache } from "../../data-access/revocation-cache";
import { TokenUsesCache } from "../../data-access/token-uses-cache";
import { TrustedIpCache } from "../../data-access/trusted-ip-cache";
import { AccessToken, TAccessTokenRecord } from "../../models/access-token";
import {
  AccessTokenClaims,
  CERTIFICATE_THUMBPRINT_CLAIM,
  TIdentityAccessTokenJwtPayload
} from "../../models/access-token-claims";
import { AccessTokenPolicy, TTrustedIp } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { RevocationMarker, TRevocationMarkerRecord } from "../../models/revocation-marker";
import { buildMachineIdentitiesStores } from "../../testing/build-machine-identities-stores";
import { InMemoryAuthMethodTrustedIps } from "../../testing/in-memory-auth-method-trusted-ips";
import { AccessTokenService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/delay", () => ({ delay: async () => undefined }));

const MAX_AGE = 7_776_000;
const AUTH_SECRET = "test-auth-secret";
const NOW_SECONDS = 1_700_000_000;
const ENFORCED_AT = new Date("2026-05-04T00:00:00.000Z");
const MARKER_SKEW_SECONDS = 300;
const IDENTITY_ID = "identity-id";
const ORG_ID = "org-id";
const USES_KEY = `identity-token-uses-remaining:${IDENTITY_ID}:token-id`;
const LEGACY_USES_KEY = `identity-token-uses-remaining:${IDENTITY_ID}:legacy-token-id`;
const VERSION_KEY = `identity-revocation-version:${IDENTITY_ID}`;

const at = (seconds: number) => new Date(seconds * 1000);

const createTokenClaims = (
  overrides: Partial<TIdentityAccessTokenJwtPayload> = {}
): TIdentityAccessTokenJwtPayload => ({
  jti: "token-id",
  iat: NOW_SECONDS,
  exp: NOW_SECONDS + 3600,
  identityId: IDENTITY_ID,
  identityName: "identity-name",
  authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
  orgId: ORG_ID,
  rootOrgId: "root-org-id",
  parentOrgId: "parent-org-id",
  ipRestrictionEnabled: false,
  clientSecretId: "",
  identityAccessTokenId: "token-id",
  authTokenType: AuthTokenType.IDENTITY_ACCESS_TOKEN,
  accessTokenTTL: 0,
  accessTokenMaxTTL: 0,
  accessTokenPeriod: 0,
  creationEpoch: NOW_SECONDS,
  identityAuth: {},
  ...overrides
});

// A JWT with every claim, signed the way the service signs one.
const signToken = ({
  ttlSeconds = 3600,
  ...overrides
}: Partial<TIdentityAccessTokenJwtPayload> & { ttlSeconds?: number } = {}) => {
  const payload: Partial<TIdentityAccessTokenJwtPayload> = createTokenClaims({
    accessTokenTTL: 3600,
    accessTokenMaxTTL: 7200,
    ...overrides
  });
  // The signer stamps these.
  delete payload.iat;
  delete payload.exp;
  delete payload.jti;
  return crypto.jwt().sign(payload, AUTH_SECRET, { jwtid: "token-id", expiresIn: ttlSeconds });
};

const verify = (accessToken: string) => crypto.jwt().verify(accessToken, AUTH_SECRET) as TIdentityAccessTokenJwtPayload;

// A JWT signed before tokens carried every claim: only its row knows the rest.
const signLegacyToken = (
  overrides: Record<string, unknown> = {},
  { expiresIn = MAX_AGE }: { expiresIn?: number | null } = {}
) =>
  crypto.jwt().sign(
    {
      identityId: IDENTITY_ID,
      clientSecretId: "",
      identityAccessTokenId: "legacy-token-id",
      authTokenType: AuthTokenType.IDENTITY_ACCESS_TOKEN,
      ...overrides
    },
    AUTH_SECRET,
    expiresIn === null ? undefined : { expiresIn }
  );

const legacyTokenRow = (overrides: Partial<TAccessTokenRecord> = {}): TAccessTokenRecord => ({
  id: "legacy-token-id",
  identityId: IDENTITY_ID,
  authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
  subOrganizationId: null,
  name: null,
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUses: 0,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenLastUsedAt: null,
  accessTokenLastRenewedAt: null,
  isAccessTokenRevoked: false,
  identityUAClientSecretId: null,
  createdAt: at(NOW_SECONDS),
  updatedAt: at(NOW_SECONDS),
  version: "1",
  ...overrides
});

const disabledMarker = () =>
  RevocationMarker.forDisabledIdentity({ identityId: IDENTITY_ID, maxTokenAgeSeconds: MAX_AGE });

const marker = (record: Partial<TRevocationMarkerRecord> & { id: string }) =>
  RevocationMarker.restore({
    identityId: IDENTITY_ID,
    expiresAt: at(NOW_SECONDS + MAX_AGE),
    revokedAt: null,
    scope: null,
    createdAt: at(NOW_SECONDS),
    updatedAt: at(NOW_SECONDS),
    ...record
  });

const arrange = async ({
  trustedIps = [],
  membership = { isActive: true },
  tokenRow = null,
  markers = []
}: {
  trustedIps?: TTrustedIp[] | null;
  membership?: { isActive: boolean } | null;
  tokenRow?: TAccessTokenRecord | null;
  markers?: RevocationMarker[];
} = {}) => {
  const stores = buildMachineIdentitiesStores();
  const keyStore = new InMemoryKeyStore();
  const membershipService = { findEffectiveOrgMembership: vi.fn().mockResolvedValue(membership) };
  const actorContextService = {
    findActorOrg: vi.fn().mockResolvedValue({ id: ORG_ID, rootOrgId: ORG_ID, parentOrgId: ORG_ID })
  };

  await stores.identityStore.insert(
    Identity.restore({
      id: IDENTITY_ID,
      name: "identity-name",
      orgId: ORG_ID,
      projectId: null,
      hasDeleteProtection: false,
      isDisabled: false,
      authMethod: null,
      createdAt: at(NOW_SECONDS),
      updatedAt: at(NOW_SECONDS),
      version: "1"
    })
  );
  const authMethodTrustedIps = new InMemoryAuthMethodTrustedIps();
  authMethodTrustedIps.set(IDENTITY_ID, IdentityAuthMethod.UNIVERSAL_AUTH, trustedIps);
  if (tokenRow) await stores.accessTokenStore.insert(AccessToken.restore(tokenRow));
  await Promise.all(markers.map((row) => stores.revocationStore.insert(row)));

  const service = new AccessTokenService(
    stores.accessTokenStore,
    stores.revocationStore,
    authMethodTrustedIps,
    stores.transactionRunner,
    new RevocationCache(keyStore),
    new TokenUsesCache(keyStore),
    new TrustedIpCache(keyStore, 0),
    new AccessTokenSigner(AUTH_SECRET),
    membershipService as never,
    actorContextService as never,
    { maxMachineIdentityTokenAgeSeconds: MAX_AGE, legacyAccessTokenExpirationEnforcedAt: ENFORCED_AT }
  );

  const revocations = () => [...(stores.revocationStore.snapshot() as Map<string, TRevocationMarkerRecord>).values()];

  // Answers the revocation cache reads by key prefix and leaves every other key to the store.
  const stubRevocationCache = ({ version, verdict }: { version?: string; verdict?: object }) => {
    const read =
      (original: (key: string, prefix?: string) => Promise<string | null>) => async (key: string, prefix?: string) => {
        if (key.startsWith("identity-revocation-version:")) return version ?? null;
        if (key.startsWith("identity-revocation-verdict:")) return verdict ? JSON.stringify(verdict) : null;
        return original(key, prefix);
      };
    const { getItem, getItemPrimary } = keyStore;
    vi.spyOn(keyStore, "getItem").mockImplementation(read(getItem));
    vi.spyOn(keyStore, "getItemPrimary").mockImplementation(read(getItemPrimary));
  };

  return {
    ...stores,
    keyStore,
    authMethodTrustedIps,
    service,
    membershipService,
    actorContextService,
    revocations,
    stubRevocationCache
  };
};

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(NOW_SECONDS));
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("AccessTokenService.issue", () => {
  test("should seed the usage counter to expire with the token, not the ceiling", async () => {
    // Setup
    const { service, keyStore } = await arrange();

    // Action
    const { identityAccessToken } = await service.issue({
      identityId: IDENTITY_ID,
      identityName: "identity-name",
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      orgId: ORG_ID,
      rootOrgId: "root-org-id",
      parentOrgId: "parent-org-id",
      subOrganizationId: null,
      policy: AccessTokenPolicy.restore({
        accessTokenTTL: 600,
        accessTokenMaxTTL: 0,
        accessTokenNumUsesLimit: 1,
        accessTokenPeriod: 0,
        accessTokenTrustedIps: []
      })
    });

    // Assert
    const key = `identity-token-uses-remaining:${IDENTITY_ID}:${identityAccessToken.id}`;
    expect(await keyStore.getItem(key)).toBe("1");
    expect(await keyStore.ttl(key)).toBe(600 + MARKER_SKEW_SECONDS);
  });
});

describe("AccessTokenService.validate", () => {
  test("should refuse a token with an active per-token marker", async () => {
    // Setup
    const { service } = await arrange({ markers: [marker({ id: "token-id" })] });

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("token has been revoked");
  });

  test("should refuse a token issued before an active identity-wide marker", async () => {
    // Setup
    const { service } = await arrange({
      markers: [marker({ id: IDENTITY_ID, revokedAt: at(NOW_SECONDS + 10) })]
    });

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("identity tokens have been revoked");
  });

  test("should allow a token issued after an identity-wide marker", async () => {
    // Setup
    const { service } = await arrange({
      markers: [marker({ id: IDENTITY_ID, revokedAt: at(NOW_SECONDS - 10) })]
    });

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).resolves.toMatchObject({ identityId: IDENTITY_ID, orgId: ORG_ID });
  });

  test("should spend a use from the Redis counter", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    await keyStore.setItemWithExpiry(USES_KEY, 60, 1);
    const decrement = vi.spyOn(keyStore, "decrementIfExists");

    // Action
    const result = await service.validate({ token: createTokenClaims({ numUsesLimit: 3 }), ipAddress: "10.0.0.1" });

    // Assert
    expect(result).toMatchObject({ identityId: IDENTITY_ID });
    expect(decrement).toHaveBeenCalledWith(USES_KEY);
    expect(await keyStore.getItem(USES_KEY)).toBe("0");
  });

  test("should reseed a lost counter from the JWT claims", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    const decrement = vi.spyOn(keyStore, "decrementIfExists");

    // Action
    await service.validate({ token: createTokenClaims({ numUsesLimit: 3 }), ipAddress: "10.0.0.1" });

    // Assert
    expect(await keyStore.getItem(USES_KEY)).toBe("2");
    expect(await keyStore.ttl(USES_KEY)).toBe(MAX_AGE + MARKER_SKEW_SECONDS);
    expect(decrement).toHaveBeenCalledTimes(1);
  });

  test("should take one use per request when concurrent first uses reseed a lost counter", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    const token = createTokenClaims({ numUsesLimit: 2 });

    // Action
    const results = await Promise.allSettled([1, 2, 3].map(() => service.validate({ token, ipAddress: "10.0.0.1" })));

    // Assert
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(await keyStore.getItem(USES_KEY)).toBe("-1");
  });

  test("should reseed a lost counter to outlive every renewed JWT, not just the one presented", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    // The presented JWT has 10 minutes left, but the max TTL allows renewed JWTs for another 90 minutes, and they all
    // share this counter.
    const token = createTokenClaims({
      numUsesLimit: 3,
      exp: NOW_SECONDS + 600,
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200,
      creationEpoch: NOW_SECONDS - 1800
    });

    // Action
    await service.validate({ token, ipAddress: "10.0.0.1" });

    // Assert
    expect(await keyStore.getItem(USES_KEY)).toBe("2");
    expect(await keyStore.ttl(USES_KEY)).toBe(5400 + MARKER_SKEW_SECONDS);
  });

  test("should reseed a lost counter of a legacy JWT with no exp to last through the legacy window", async () => {
    // Setup
    // Thirty days into the legacy window, with the row's max TTL long spent. The JWT still authenticates, so the
    // counter has to outlive it rather than the spent budget.
    const thirtyDays = 30 * 24 * 60 * 60;
    vi.setSystemTime(new Date(ENFORCED_AT.getTime() + thirtyDays * 1000));
    const { service, keyStore } = await arrange({ tokenRow: legacyTokenRow({ accessTokenNumUsesLimit: 3 }) });
    const token = verify(signLegacyToken({}, { expiresIn: null }));

    // Action
    const result = await service.validate({ token, ipAddress: "10.0.0.1" });

    // Assert
    expect(token.exp).toBeUndefined();
    expect(result).toMatchObject({ identityId: IDENTITY_ID });
    expect(await keyStore.getItem(LEGACY_USES_KEY)).toBe("2");
    expect(await keyStore.ttl(LEGACY_USES_KEY)).toBe(MAX_AGE - thirtyDays + MARKER_SKEW_SECONDS);
  });

  test("should not reseed a lost counter for a JWT that expired after it was verified", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    const { getItem } = keyStore;
    vi.spyOn(keyStore, "getItem").mockImplementation(async (key, prefix) => {
      if (key.startsWith("identity-token-uses-remaining:")) vi.setSystemTime(at(NOW_SECONDS + 3600));
      return getItem(key, prefix);
    });

    // Action
    const result = service.validate({ token: createTokenClaims({ numUsesLimit: 3 }), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow(jwt.TokenExpiredError);
    expect(await keyStore.getItemPrimary(USES_KEY)).toBeNull();
  });

  test("should refuse without recreating a counter that expired between the read and the decrement", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    await keyStore.setItemWithExpiry(USES_KEY, 60, 2);
    vi.spyOn(keyStore, "decrementIfExists").mockImplementation(async (key) => {
      await keyStore.deleteItem(key);
      return null;
    });

    // Action
    const result = service.validate({ token: createTokenClaims({ numUsesLimit: 3 }), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("could not be recorded");
    expect(await keyStore.getItem(USES_KEY)).toBeNull();
  });

  test("should not touch a usage counter for an unlimited token", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    const decrement = vi.spyOn(keyStore, "decrementIfExists");

    // Action
    const result = await service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    expect(result).toMatchObject({ identityId: IDENTITY_ID });
    expect(await keyStore.getItem(USES_KEY)).toBeNull();
    expect(decrement).not.toHaveBeenCalled();
    expect(await keyStore.ttl(`identity-trusted-ips:${IDENTITY_ID}:universal-auth`)).toBe(300);
  });

  test("should refuse an exhausted counter", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    await keyStore.setItemWithExpiry(USES_KEY, 60, 0);

    // Action
    const result = service.validate({ token: createTokenClaims({ numUsesLimit: 3 }), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("usage limit reached");
  });

  test("should authenticate a legacy Universal Auth token from its row", async () => {
    // Setup
    const { service, accessTokenStore, membershipService } = await arrange({ tokenRow: legacyTokenRow() });
    const findById = vi.spyOn(accessTokenStore, "findById");
    const token = verify(signLegacyToken());

    // Action
    const result = await service.validate({ token, ipAddress: "10.0.0.1" });

    // Assert
    expect(token.jti).toBeUndefined();
    expect(token.orgId).toBeUndefined();
    expect(result).toMatchObject({ identityId: IDENTITY_ID, orgId: ORG_ID, rootOrgId: ORG_ID, parentOrgId: ORG_ID });
    expect(findById).toHaveBeenCalledWith("legacy-token-id");
    expect(membershipService.findEffectiveOrgMembership).toHaveBeenCalledWith({
      actor: Actor.identity(IDENTITY_ID),
      orgId: ORG_ID
    });
  });

  test("should fall back to the root org for a legacy token of a sub-org with no parent", async () => {
    // Setup
    const { service, actorContextService } = await arrange({ tokenRow: legacyTokenRow() });
    actorContextService.findActorOrg.mockResolvedValue({ id: ORG_ID, rootOrgId: "root-org-id", parentOrgId: ORG_ID });

    // Action
    const result = await service.validate({ token: verify(signLegacyToken()), ipAddress: "10.0.0.1" });

    // Assert
    expect(result).toMatchObject({ rootOrgId: "root-org-id", parentOrgId: "root-org-id" });
  });

  test("should refuse a legacy token whose row is missing", async () => {
    // Setup
    const { service } = await arrange();
    const token = verify(signLegacyToken());

    // Action
    const result = service.validate({ token, ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("Cannot renew revoked or unknown access token");
  });

  test("should allow a legacy JWT without exp until the enforcement date plus the max age", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.validate({
      token: createTokenClaims({ exp: undefined, iat: NOW_SECONDS - MAX_AGE - 1 }),
      ipAddress: "10.0.0.1"
    });

    // Assert
    await expect(result).resolves.toMatchObject({ identityId: IDENTITY_ID });
  });

  test("should refuse a legacy JWT without exp after the enforcement date plus the max age", async () => {
    // Setup
    const { service } = await arrange();
    vi.setSystemTime(new Date(ENFORCED_AT.getTime() + MAX_AGE * 1000 + 1));

    // Action
    const result = service.validate({ token: createTokenClaims({ exp: undefined }), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("exceeded max age");
  });

  test("should check the current trusted IPs even when the token was issued without IP restrictions", async () => {
    // Setup
    const { service, authMethodTrustedIps } = await arrange({
      trustedIps: [{ ipAddress: "10.0.0.0", prefix: 24, type: IPType.IPV4 }]
    });
    const findTrustedIps = vi.spyOn(authMethodTrustedIps, "findTrustedIpsByAuthMethod");

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "192.168.1.1" });

    // Assert
    await expect(result).rejects.toThrow("current IP address");
    expect(findTrustedIps).toHaveBeenCalledWith(IDENTITY_ID, IdentityAuthMethod.UNIVERSAL_AUTH);
  });

  test("should allow a wildcard trusted IP", async () => {
    // Setup
    const { service } = await arrange({ trustedIps: [{ ipAddress: "0.0.0.0/0", prefix: 0, type: IPType.IPV4 }] });

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "192.168.1.1" });

    // Assert
    await expect(result).resolves.toMatchObject({ identityId: IDENTITY_ID, orgId: ORG_ID });
  });

  test("should refuse an identity that is no longer a member of the org", async () => {
    // Setup
    const { service } = await arrange({ membership: null });

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("not a member");
  });

  test("should refuse an identity whose org membership is inactive", async () => {
    // Setup
    const { service } = await arrange({ membership: { isActive: false } });

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("membership is inactive");
  });

  test("should refuse a token of a disabled identity and cache the deny stamped with the live version", async () => {
    // Setup
    const { service, keyStore, membershipService, stubRevocationCache } = await arrange({
      markers: [disabledMarker()]
    });
    stubRevocationCache({ version: "7" });
    const write = vi.spyOn(keyStore, "setItemWithExpiry");

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to authorize: this machine identity is disabled. Ask an admin to enable it."
    );
    expect(membershipService.findEffectiveOrgMembership).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining(`identity-revocation-verdict:${IDENTITY_ID}:`),
      expect.any(Number),
      JSON.stringify({ deny: "identity-disabled", v: 7 })
    );
  });

  test("should refuse renewing a token of a disabled identity", async () => {
    // Setup
    const { service } = await arrange({ markers: [disabledMarker()] });

    // Action
    const result = service.renew({ accessToken: signToken({ ttlSeconds: MAX_AGE, accessTokenMaxTTL: 0 }) });

    // Assert
    await expect(result).rejects.toThrow("Cannot renew: this machine identity is disabled. Ask an admin to enable it.");
  });

  test("should re-check a stale disabled deny and allow the same token once the identity is enabled", async () => {
    // Setup
    // The deny was stamped at version 5; enabling the identity bumped the version to 6.
    const { service, keyStore, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "6", verdict: { deny: "identity-disabled", v: 5 } });
    const write = vi.spyOn(keyStore, "setItemWithExpiry");

    // Action
    const result = await service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    expect(result).toMatchObject({ identityId: IDENTITY_ID });
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining(`identity-revocation-verdict:${IDENTITY_ID}:`),
      expect.any(Number),
      JSON.stringify({ v: 6 })
    );
  });

  test("should deny from a disabled deny stamped with the current version without reading the markers", async () => {
    // Setup
    const { service, revocationStore, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "5", verdict: { deny: "identity-disabled", v: 5 } });
    const findMarkers = vi.spyOn(revocationStore, "findActiveForToken");

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("this machine identity is disabled");
    expect(findMarkers).not.toHaveBeenCalled();
  });

  test("should find a disabled identity through its marker without reading the identity", async () => {
    // Setup
    const { service, identityStore, stubRevocationCache } = await arrange({ markers: [disabledMarker()] });
    stubRevocationCache({ version: "7" });
    const findIdentity = vi.spyOn(identityStore, "findById");

    // Action
    // Issued after the marker, as a login racing the disable would be.
    const result = service.validate({
      token: createTokenClaims({ iat: NOW_SECONDS + 60 }),
      ipAddress: "10.0.0.1"
    });

    // Assert
    await expect(result).rejects.toThrow("this machine identity is disabled");
    expect(findIdentity).not.toHaveBeenCalled();
  });

  test("should serve a cached allow without reading markers or the membership", async () => {
    // Setup
    const { service, revocationStore, membershipService, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "5", verdict: { v: 5 } });
    const findMarkers = vi.spyOn(revocationStore, "findActiveForToken");

    // Action
    const result = await service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    expect(result).toMatchObject({ identityId: IDENTITY_ID });
    expect(findMarkers).not.toHaveBeenCalled();
    expect(membershipService.findEffectiveOrgMembership).not.toHaveBeenCalled();
  });

  test("should serve a cached deny without reading markers", async () => {
    // Setup
    const { service, revocationStore, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "5", verdict: { deny: "token" } });
    const findMarkers = vi.spyOn(revocationStore, "findActiveForToken");

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("token has been revoked");
    expect(findMarkers).not.toHaveBeenCalled();
  });

  test("should re-read the markers when the cached allow is stamped with an older version", async () => {
    // Setup
    const { service, keyStore, revocationStore, membershipService, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "6", verdict: { v: 5 } });
    const findMarkers = vi.spyOn(revocationStore, "findActiveForToken");
    const write = vi.spyOn(keyStore, "setItemWithExpiry");

    // Action
    const result = await service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    expect(result).toMatchObject({ identityId: IDENTITY_ID });
    expect(findMarkers).toHaveBeenCalledTimes(1);
    expect(findMarkers).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: expect.arrayContaining([ORG_ID]) as unknown as string[] })
    );
    expect(membershipService.findEffectiveOrgMembership).toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining(`identity-revocation-verdict:${IDENTITY_ID}:`),
      expect.any(Number),
      JSON.stringify({ v: 6 })
    );
  });

  test("should deny from a membership deny stamped with the current version without re-reading the membership", async () => {
    // Setup
    const { service, membershipService, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "5", verdict: { deny: "org-membership", v: 5 } });

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("not a member");
    expect(membershipService.findEffectiveOrgMembership).not.toHaveBeenCalled();
  });

  test("should cache a membership deny stamped with the live version", async () => {
    // Setup
    const { service, keyStore, stubRevocationCache } = await arrange({ membership: null });
    stubRevocationCache({ version: "7" });
    const write = vi.spyOn(keyStore, "setItemWithExpiry");

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("not a member");
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining(`identity-revocation-verdict:${IDENTITY_ID}:`),
      expect.any(Number),
      JSON.stringify({ deny: "org-membership", v: 7 })
    );
  });

  test("should re-check a stale membership deny and allow once the membership is restored", async () => {
    // Setup
    // The deny was stamped at version 5; restoring the membership bumped the version to 6.
    const { service, keyStore, membershipService, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "6", verdict: { deny: "org-membership", v: 5 } });
    const write = vi.spyOn(keyStore, "setItemWithExpiry");

    // Action
    const result = await service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    expect(result).toMatchObject({ identityId: IDENTITY_ID });
    expect(membershipService.findEffectiveOrgMembership).toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining(`identity-revocation-verdict:${IDENTITY_ID}:`),
      expect.any(Number),
      JSON.stringify({ v: 6 })
    );
  });

  test("should re-check an unstamped membership deny instead of trusting it", async () => {
    // Setup
    const { service, membershipService, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "5", verdict: { deny: "org-membership" } });

    // Action
    const result = await service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    expect(result).toMatchObject({ identityId: IDENTITY_ID });
    expect(membershipService.findEffectiveOrgMembership).toHaveBeenCalled();
  });

  test("should serve a cached marker deny whatever its version", async () => {
    // Setup
    const { service, revocationStore, stubRevocationCache } = await arrange();
    stubRevocationCache({ version: "9", verdict: { deny: "auth-method", v: 5 } });
    const findMarkers = vi.spyOn(revocationStore, "findActiveForToken");

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("auth method has been revoked");
    expect(findMarkers).not.toHaveBeenCalled();
  });

  test("should fall back to the markers when the verdict cache read fails", async () => {
    // Setup
    const { service, keyStore, revocationStore } = await arrange({ markers: [marker({ id: "token-id" })] });
    const { getItem, getItemPrimary } = keyStore;
    const failRevocationReads =
      (original: typeof getItem) =>
      async (key: string, prefix?: string): Promise<string | null> => {
        if (key.startsWith("identity-revocation-")) throw new Error("redis down");
        return original(key, prefix);
      };
    vi.spyOn(keyStore, "getItem").mockImplementation(failRevocationReads(getItem));
    vi.spyOn(keyStore, "getItemPrimary").mockImplementation(failRevocationReads(getItemPrimary));
    const findMarkers = vi.spyOn(revocationStore, "findActiveForToken");

    // Action
    const result = service.validate({ token: createTokenClaims(), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("token has been revoked");
    expect(findMarkers).toHaveBeenCalled();
  });
});

describe("AccessTokenService.renew", () => {
  test("should refuse a token with a per-token marker", async () => {
    // Setup
    const { service } = await arrange({ markers: [marker({ id: "token-id" })] });

    // Action
    const result = service.renew({ accessToken: signToken({ ttlSeconds: MAX_AGE, accessTokenMaxTTL: 0 }) });

    // Assert
    await expect(result).rejects.toThrow("token has been revoked");
  });

  test("should renew an active token into a JWT that authenticates", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const renewed = await service.renew({ accessToken: signToken() });

    // Assert
    const renewedClaims = verify(renewed.accessToken);
    expect(renewed.expiresIn).toBe(3600);
    expect(renewedClaims).toMatchObject({
      jti: "token-id",
      identityId: IDENTITY_ID,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200,
      creationEpoch: NOW_SECONDS
    });
    await expect(service.validate({ token: renewedClaims, ipAddress: "10.0.0.1" })).resolves.toMatchObject({
      identityId: IDENTITY_ID
    });
  });

  test("should refuse a token issued before an identity-wide marker", async () => {
    // Setup
    const { service } = await arrange({
      markers: [marker({ id: IDENTITY_ID, revokedAt: at(NOW_SECONDS + 10) })]
    });

    // Action
    const result = service.renew({ accessToken: signToken() });

    // Assert
    await expect(result).rejects.toThrow("identity tokens have been revoked");
  });

  test("should refuse an exhausted counter", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    await keyStore.setItemWithExpiry(USES_KEY, 60, 0);

    // Action
    const result = service.renew({ accessToken: signToken({ numUsesLimit: 2 }) });

    // Assert
    await expect(result).rejects.toThrow("Cannot renew exhausted access token");
  });

  test("should reseed the counter to expire with the renewed token", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    await keyStore.setItemWithExpiry(USES_KEY, 60, 1);

    // Action
    await service.renew({ accessToken: signToken({ numUsesLimit: 2 }) });

    // Assert
    expect(await keyStore.getItem(USES_KEY)).toBe("1");
    expect(await keyStore.ttl(USES_KEY)).toBe(3600 + MARKER_SKEW_SECONDS);
  });

  test("should not renew with a fresh budget when the JWT expired after it was verified", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    const { getItem } = keyStore;
    vi.spyOn(keyStore, "getItem").mockImplementation(async (key, prefix) => {
      if (key.startsWith("identity-token-uses-remaining:")) vi.setSystemTime(at(NOW_SECONDS + 3600));
      return getItem(key, prefix);
    });

    // Action
    const result = service.renew({ accessToken: signToken({ numUsesLimit: 2 }) });

    // Assert
    await expect(result).rejects.toThrow(jwt.TokenExpiredError);
    expect(await keyStore.getItemPrimary(USES_KEY)).toBeNull();
  });

  test("should keep the method-specific auth details of a legacy token", async () => {
    // Setup
    const { service } = await arrange({ tokenRow: legacyTokenRow({ authMethod: IdentityAuthMethod.OIDC_AUTH }) });
    const accessToken = signLegacyToken({ identityAuth: { oidc: { claims: { sub: "legacy-sub" } } } });

    // Action
    const renewed = await service.renew({ accessToken });

    // Assert
    expect(verify(renewed.accessToken).identityAuth).toEqual({ oidc: { claims: { sub: "legacy-sub" } } });
  });

  test("should sign an empty identityAuth for a legacy token that carried none", async () => {
    // Setup
    const { service } = await arrange({ tokenRow: legacyTokenRow() });

    // Action
    const renewed = await service.renew({ accessToken: signLegacyToken() });

    // Assert
    expect(verify(renewed.accessToken).identityAuth).toEqual({});
  });

  test("should renew a legacy token from its row into a token with every claim", async () => {
    // Setup
    const { service } = await arrange({ tokenRow: legacyTokenRow() });

    // Action
    const renewed = await service.renew({ accessToken: signLegacyToken() });

    // Assert
    expect(renewed.expiresIn).toBe(3600);
    expect(verify(renewed.accessToken)).toMatchObject({
      jti: "legacy-token-id",
      identityId: IDENTITY_ID,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200,
      accessTokenPeriod: 0,
      creationEpoch: NOW_SECONDS
    });
  });

  test("should renew a legacy token without exp and with an old iat during the grace window", async () => {
    // Setup
    const { service } = await arrange({ tokenRow: legacyTokenRow() });
    const accessToken = signLegacyToken({ iat: NOW_SECONDS - MAX_AGE - 1 }, { expiresIn: null });

    // Action
    const renewed = await service.renew({ accessToken });

    // Assert
    expect(verify(renewed.accessToken)).toMatchObject({
      jti: "legacy-token-id",
      identityId: IDENTITY_ID,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH
    });
  });

  test("should refuse a legacy token without exp after the enforcement date plus the max age", async () => {
    // Setup
    const { service } = await arrange({ tokenRow: legacyTokenRow() });
    const accessToken = signLegacyToken({}, { expiresIn: null });
    vi.setSystemTime(new Date(ENFORCED_AT.getTime() + MAX_AGE * 1000 + 1));

    // Action
    const result = service.renew({ accessToken });

    // Assert
    await expect(result).rejects.toThrow("exceeded max age");
  });

  test("should refuse a legacy token whose row is missing", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.renew({ accessToken: signLegacyToken() });

    // Assert
    await expect(result).rejects.toThrow("Cannot renew revoked or unknown access token");
  });

  test("should refuse a legacy token whose row is revoked", async () => {
    // Setup
    const { service } = await arrange({ tokenRow: legacyTokenRow({ isAccessTokenRevoked: true }) });

    // Action
    const result = service.renew({ accessToken: signLegacyToken() });

    // Assert
    await expect(result).rejects.toThrow("Cannot renew revoked or unknown access token");
  });

  test("should refuse a legacy token whose scope org is gone", async () => {
    // Setup
    const { service, actorContextService } = await arrange({ tokenRow: legacyTokenRow() });
    actorContextService.findActorOrg.mockResolvedValue(null);

    // Action
    const result = service.renew({ accessToken: signLegacyToken() });

    // Assert
    await expect(result).rejects.toThrow("Cannot renew revoked or unknown access token");
  });

  test("should refuse a legacy token whose max TTL is spent", async () => {
    // Setup
    const { service } = await arrange({
      tokenRow: legacyTokenRow({ accessTokenTTL: 3600, accessTokenMaxTTL: 3600, createdAt: at(NOW_SECONDS - 3600) })
    });

    // Action
    const result = service.renew({ accessToken: signLegacyToken() });

    // Assert
    await expect(result).rejects.toThrow("has reached its max TTL");
  });

  test("should refuse a JWT that is not an identity access token", async () => {
    // Setup
    const { service } = await arrange();
    const accessToken = signToken({ authTokenType: AuthTokenType.ACCESS_TOKEN });

    // Action
    const result = service.renew({ accessToken });

    // Assert
    await expect(result).rejects.toThrow("Token is not an identity access token");
  });
});

describe("AccessTokenService.revoke", () => {
  test("should write a per-token marker until the JWT exp for a token with no configured TTL", async () => {
    // Setup
    const { service, revocations } = await arrange();
    const accessToken = signToken({ ttlSeconds: MAX_AGE, accessTokenTTL: 0, accessTokenMaxTTL: 0 });

    // Action
    await service.revoke(accessToken);

    // Assert
    // No TTL and no max TTL: the marker lasts the whole ceiling, plus the skew.
    expect(revocations()).toEqual([
      expect.objectContaining({
        id: "token-id",
        identityId: IDENTITY_ID,
        revokedAt: null,
        scope: null,
        expiresAt: at(NOW_SECONDS + MAX_AGE + MARKER_SKEW_SECONDS)
      })
    ]);
  });

  test("should write a per-token marker for a legacy token clamped to its max TTL", async () => {
    // Setup
    const { service, revocations } = await arrange({ tokenRow: legacyTokenRow() });

    // Action
    await service.revoke(signLegacyToken());

    // Assert
    expect(revocations()).toEqual([
      expect.objectContaining({
        id: "legacy-token-id",
        identityId: IDENTITY_ID,
        expiresAt: at(NOW_SECONDS + 7200 + MARKER_SKEW_SECONDS)
      })
    ]);
  });

  test("should end the marker one issuance TTL and the skew after the JWT exp", async () => {
    // Setup
    // TTL 2h and max TTL 30d: the marker drains about 2h after exp, not in 30d.
    const twoHours = 7200;
    const { service, revocations } = await arrange();
    const accessToken = signToken({ ttlSeconds: twoHours, accessTokenTTL: twoHours, accessTokenMaxTTL: 2_592_000 });

    // Action
    await service.revoke(accessToken);

    // Assert
    expect(revocations()).toEqual([
      expect.objectContaining({
        id: "token-id",
        expiresAt: at(NOW_SECONDS + twoHours + twoHours + MARKER_SKEW_SECONDS)
      })
    ]);
  });

  test("should bump the identity revocation version after writing the marker", async () => {
    // Setup
    const { service, keyStore, revocations } = await arrange();
    const bump = vi.spyOn(keyStore, "incrementSeededWithExpiry");

    // Action
    await service.revoke(signToken());

    // Assert
    expect(revocations()).toHaveLength(1);
    expect(bump).toHaveBeenCalledWith(VERSION_KEY, expect.any(Number), expect.any(Number));
  });
});

describe("AccessTokenService.revokeAllForIdentity", () => {
  test("should write the identity-wide marker and bump the version", async () => {
    // Setup
    const { service, keyStore, revocations } = await arrange();
    const bump = vi.spyOn(keyStore, "incrementSeededWithExpiry");

    // Action
    await service.revokeAllForIdentity(IDENTITY_ID);

    // Assert
    expect(revocations()).toEqual([
      expect.objectContaining({
        id: IDENTITY_ID,
        identityId: IDENTITY_ID,
        scope: null,
        revokedAt: at(NOW_SECONDS),
        expiresAt: at(NOW_SECONDS + MAX_AGE)
      })
    ]);
    expect(bump).toHaveBeenCalledWith(VERSION_KEY, expect.any(Number), expect.any(Number));
  });
});

describe("AccessTokenService.revokeAllForClientSecret", () => {
  test("should refuse tokens of that client secret issued before now", async () => {
    // Setup
    const { service } = await arrange();
    const token = createTokenClaims({ clientSecretId: "secret-id", iat: NOW_SECONDS - 1 });

    // Action
    await service.revokeAllForClientSecret({ identityId: IDENTITY_ID, clientSecretId: "secret-id" });

    // Assert
    await expect(service.validate({ token, ipAddress: "10.0.0.1" })).rejects.toThrow("client secret has been revoked");
  });
});

describe("AccessTokenTransaction.insertAuthMethodRevocation", () => {
  test("should refuse tokens of that auth method issued before now", async () => {
    // Setup
    const { service, transactionRunner } = await arrange();
    const token = createTokenClaims({ iat: NOW_SECONDS - 1 });

    // Action
    await transactionRunner.run(({ tx }) =>
      service
        .within(tx)
        .insertAuthMethodRevocation({ identityId: IDENTITY_ID, authMethod: IdentityAuthMethod.UNIVERSAL_AUTH })
    );

    // Assert
    await expect(service.validate({ token, ipAddress: "10.0.0.1" })).rejects.toThrow("auth method has been revoked");
  });
});

describe("AccessTokenService.revokeToken", () => {
  test("should write a per-token marker until the given expiry", async () => {
    // Setup
    const { service, revocations } = await arrange();

    // Action
    await service.revokeToken({ tokenId: "token-id", identityId: IDENTITY_ID, expiresAt: at(NOW_SECONDS + 60) });

    // Assert
    expect(revocations()).toEqual([expect.objectContaining({ id: "token-id", expiresAt: at(NOW_SECONDS + 60) })]);
  });

  test("should skip a marker that would already have expired", async () => {
    // Setup
    const { service, revocations, keyStore } = await arrange();
    const bump = vi.spyOn(keyStore, "incrementSeededWithExpiry");

    // Action
    await service.revokeToken({ tokenId: "token-id", identityId: IDENTITY_ID, expiresAt: at(NOW_SECONDS - 1) });

    // Assert
    expect(revocations()).toEqual([]);
    expect(bump).not.toHaveBeenCalled();
  });
});

describe("AccessTokenService.bumpRevocationVersion", () => {
  test("should bump the version without writing a marker", async () => {
    // Setup
    const { service, keyStore, revocations } = await arrange();
    const bump = vi.spyOn(keyStore, "incrementSeededWithExpiry");

    // Action
    await service.bumpRevocationVersion(IDENTITY_ID);

    // Assert
    expect(revocations()).toEqual([]);
    expect(bump).toHaveBeenCalledWith(VERSION_KEY, expect.any(Number), expect.any(Number));
  });

  test("should log and swallow a failed bump", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    vi.spyOn(keyStore, "incrementSeededWithExpiry").mockRejectedValue(new Error("redis down"));

    // Action
    const result = service.bumpRevocationVersion(IDENTITY_ID);

    // Assert
    await expect(result).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(Error),
      `identity-revocation: failed to bump version [identityId=${IDENTITY_ID}]`
    );
  });
});

describe("AccessTokenService.within", () => {
  test("should write the identity-wide marker in the caller's transaction without bumping", async () => {
    // Setup
    const { service, keyStore, revocations, transactionRunner } = await arrange();
    const bump = vi.spyOn(keyStore, "incrementSeededWithExpiry");

    // Action
    await transactionRunner.run(({ tx }) => service.within(tx).insertIdentityRevocation(IDENTITY_ID));

    // Assert
    expect(revocations()).toEqual([
      expect.objectContaining({ id: IDENTITY_ID, revokedAt: at(NOW_SECONDS), expiresAt: at(NOW_SECONDS + MAX_AGE) })
    ]);
    expect(bump).not.toHaveBeenCalled();
  });

  test("should write an org-scoped marker in the caller's transaction without bumping", async () => {
    // Setup
    const { service, keyStore, revocations, transactionRunner } = await arrange();
    const bump = vi.spyOn(keyStore, "incrementSeededWithExpiry");

    // Action
    await transactionRunner.run(({ tx }) =>
      service.within(tx).insertOrgMembershipRevocation({ identityId: IDENTITY_ID, orgId: ORG_ID })
    );

    // Assert
    expect(revocations()).toEqual([
      expect.objectContaining({
        identityId: IDENTITY_ID,
        scope: ORG_ID,
        revokedAt: at(NOW_SECONDS),
        expiresAt: at(NOW_SECONDS + MAX_AGE)
      })
    ]);
    expect(bump).not.toHaveBeenCalled();
  });

  test("should remove the org-scoped markers in the caller's transaction without bumping", async () => {
    // Setup
    const { service, keyStore, revocations, transactionRunner } = await arrange({
      markers: [marker({ id: "org-marker", scope: ORG_ID }), marker({ id: "other-marker", scope: "other-org" })]
    });
    const bump = vi.spyOn(keyStore, "incrementSeededWithExpiry");

    // Action
    await transactionRunner.run(({ tx }) =>
      service.within(tx).removeOrgMembershipRevocations({ identityId: IDENTITY_ID, orgId: ORG_ID })
    );

    // Assert
    expect(revocations().map((row) => row.id)).toEqual(["other-marker"]);
    expect(bump).not.toHaveBeenCalled();
  });

  test("should drop the marker when the caller's transaction rolls back", async () => {
    // Setup
    const { service, revocations, transactionRunner } = await arrange();

    // Action
    const result = transactionRunner.run(async ({ tx }) => {
      await service.within(tx).insertAuthMethodRevocation({
        identityId: IDENTITY_ID,
        authMethod: IdentityAuthMethod.UNIVERSAL_AUTH
      });
      throw new Error("caller failed");
    });

    // Assert
    await expect(result).rejects.toThrow("caller failed");
    expect(revocations()).toEqual([]);
  });

  test("should store a persisted token's row and leave its counter for the first use to seed", async () => {
    // Setup
    const { service, keyStore, accessTokenStore, transactionRunner } = await arrange();

    // Action
    const { accessToken, identityAccessToken } = await transactionRunner.run(({ tx }) =>
      service.within(tx).issuePersisted({
        identityId: IDENTITY_ID,
        identityName: "identity-name",
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        orgId: ORG_ID,
        rootOrgId: ORG_ID,
        parentOrgId: ORG_ID,
        subOrganizationId: null,
        name: "ci",
        policy: AccessTokenPolicy.restore({
          accessTokenTTL: 600,
          accessTokenMaxTTL: 0,
          accessTokenNumUsesLimit: 2,
          accessTokenPeriod: 0,
          accessTokenTrustedIps: []
        })
      })
    );

    // Assert
    const stored = await accessTokenStore.findById(identityAccessToken.id);
    expect(stored?.token.name).toBe("ci");
    expect(verify(accessToken)).toMatchObject({ jti: identityAccessToken.id, numUsesLimit: 2 });
    expect(await keyStore.getItem(`identity-token-uses-remaining:${IDENTITY_ID}:${identityAccessToken.id}`)).toBeNull();
  });
});

describe("AccessTokenService.invalidateTrustedIps", () => {
  test("should make the next validation read the current trusted IPs", async () => {
    // Setup
    const { service, authMethodTrustedIps } = await arrange();
    await service.validate({ token: createTokenClaims(), ipAddress: "192.168.1.1" });
    authMethodTrustedIps.set(IDENTITY_ID, IdentityAuthMethod.UNIVERSAL_AUTH, [
      { ipAddress: "10.0.0.0", prefix: 24, type: IPType.IPV4 }
    ]);

    // Action
    await service.invalidateTrustedIps({ identityId: IDENTITY_ID, authMethod: IdentityAuthMethod.UNIVERSAL_AUTH });

    // Assert
    await expect(service.validate({ token: createTokenClaims(), ipAddress: "192.168.1.1" })).rejects.toThrow(
      "current IP address"
    );
  });
});

describe("AccessTokenService.pruneExpiredTokens", () => {
  test("should delete batches until one comes back empty", async () => {
    // Setup
    const { service, accessTokenStore } = await arrange();
    const deleteBatch = vi
      .spyOn(accessTokenStore, "deleteExpiredBatch")
      .mockResolvedValueOnce(5000)
      .mockResolvedValueOnce(12)
      .mockResolvedValueOnce(0);

    // Action
    const deleted = await service.pruneExpiredTokens();

    // Assert
    expect(deleted).toBe(5012);
    expect(deleteBatch).toHaveBeenCalledTimes(3);
    expect(deleteBatch).toHaveBeenCalledWith({ now: at(NOW_SECONDS), limit: 5000 });
  });

  test("should retry a failed batch and stop after three failures in a row", async () => {
    // Setup
    const { service, accessTokenStore } = await arrange();
    const deleteBatch = vi
      .spyOn(accessTokenStore, "deleteExpiredBatch")
      .mockResolvedValueOnce(7)
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(3)
      .mockRejectedValue(new Error("timeout"));

    // Action
    const deleted = await service.pruneExpiredTokens();

    // Assert
    expect(deleted).toBe(10);
    expect(deleteBatch).toHaveBeenCalledTimes(6);
    expect(logger.error).toHaveBeenCalledWith(
      "IdentityAccessTokenPrune: Pruning failed and stopped after 3 consecutive retries."
    );
  });
});

describe("AccessTokenService.pruneExpiredRevocations", () => {
  test("should delete only the expired markers", async () => {
    // Setup
    const { service, revocations } = await arrange({
      markers: [marker({ id: "expired", expiresAt: at(NOW_SECONDS - 1) }), marker({ id: "live" })]
    });

    // Action
    const deleted = await service.pruneExpiredRevocations();

    // Assert
    expect(deleted).toBe(1);
    expect(revocations().map((row) => row.id)).toEqual(["live"]);
  });

  test("should report persistent errors after three failures in a row", async () => {
    // Setup
    const { service, revocationStore } = await arrange();
    vi.spyOn(revocationStore, "deleteExpiredBatch").mockRejectedValue(new Error("timeout"));

    // Action
    const deleted = await service.pruneExpiredRevocations();

    // Assert
    expect(deleted).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("completed with persistent errors after 3 retries")
    );
  });
});

let boundPem: string;
let otherPem: string;
let boundThumbprint: string;

const makeCertificatePem = async (commonName: string) => {
  const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = await globalThis.crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    name: `CN=${commonName}`,
    notBefore: new Date("2020-01-01T00:00:00Z"),
    notAfter: new Date("2040-01-01T00:00:00Z"),
    signingAlgorithm: alg,
    keys
  });
  return cert.toString("pem");
};

const asHeader = (pem: string) => encodeURIComponent(pem);

const signBoundToken = ({ numUsesLimit }: { numUsesLimit?: number } = {}) =>
  signToken({
    authMethod: IdentityAuthMethod.TLS_CERT_AUTH,
    numUsesLimit,
    cnf: AccessTokenClaims.certificateConfirmation(new crypto.nativeCrypto.X509Certificate(boundPem).raw)
  });

beforeAll(async () => {
  x509.cryptoProvider.set(globalThis.crypto);
  boundPem = await makeCertificatePem("bound-client");
  otherPem = await makeCertificatePem("other-client");
  boundThumbprint = crypto.nativeCrypto
    .createHash("sha256")
    .update(new crypto.nativeCrypto.X509Certificate(boundPem).raw)
    .digest("base64url");
});

describe("AccessTokenService.validate with a certificate-bound token", () => {
  test("should accept a bound token when the matching certificate is presented", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.validate({
      token: verify(signBoundToken()),
      ipAddress: "10.0.0.1",
      clientCertificate: asHeader(boundPem)
    });

    // Assert
    await expect(result).resolves.toMatchObject({ identityId: IDENTITY_ID });
  });

  test("should use the leaf when the proxy forwards a full chain", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.validate({
      token: verify(signBoundToken()),
      ipAddress: "10.0.0.1",
      clientCertificate: asHeader(`${boundPem}\n${otherPem}`)
    });

    // Assert
    await expect(result).resolves.toMatchObject({ identityId: IDENTITY_ID });
  });

  test("should refuse a bound token when no certificate is presented", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.validate({ token: verify(signBoundToken()), ipAddress: "10.0.0.1" });

    // Assert
    await expect(result).rejects.toThrow("no client certificate was presented");
  });

  test("should refuse a bound token when a different certificate is presented", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.validate({
      token: verify(signBoundToken()),
      ipAddress: "10.0.0.1",
      clientCertificate: asHeader(otherPem)
    });

    // Assert
    await expect(result).rejects.toThrow("does not match the certificate the access token is bound to");
  });

  test("should refuse a bound token when the certificate header cannot be parsed", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.validate({
      token: verify(signBoundToken()),
      ipAddress: "10.0.0.1",
      clientCertificate: "%E0%A4%A"
    });

    // Assert
    await expect(result).rejects.toThrow("client certificate header could not be read");
  });

  test("should not spend a use when the certificate does not match", async () => {
    // Setup
    const { service, keyStore } = await arrange();
    await keyStore.setItemWithExpiry(USES_KEY, 60, 3);
    const decrement = vi.spyOn(keyStore, "decrementIfExists");

    // Action
    const result = service.validate({
      token: verify(signBoundToken({ numUsesLimit: 3 })),
      ipAddress: "10.0.0.1",
      clientCertificate: asHeader(otherPem)
    });

    // Assert
    await expect(result).rejects.toThrow();
    expect(decrement).not.toHaveBeenCalled();
    expect(await keyStore.getItem(USES_KEY)).toBe("3");
  });

  test("should ignore the certificate header for an unbound token", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.validate({
      token: createTokenClaims(),
      ipAddress: "10.0.0.1",
      clientCertificate: asHeader(otherPem)
    });

    // Assert
    await expect(result).resolves.toMatchObject({ identityId: IDENTITY_ID });
  });
});

describe("AccessTokenService.renew with a certificate-bound token", () => {
  test("should keep the binding on renewal when the matching certificate is presented", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const renewed = await service.renew({ accessToken: signBoundToken(), clientCertificate: asHeader(boundPem) });

    // Assert
    expect(verify(renewed.accessToken).cnf).toEqual({ [CERTIFICATE_THUMBPRINT_CLAIM]: boundThumbprint });
  });

  test("should refuse renewal without the bound certificate", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const withoutCertificate = service.renew({ accessToken: signBoundToken() });
    const withOtherCertificate = service.renew({
      accessToken: signBoundToken(),
      clientCertificate: asHeader(otherPem)
    });

    // Assert
    await expect(withoutCertificate).rejects.toThrow(
      "Cannot renew: access token is bound to a client certificate, but no client certificate was presented"
    );
    await expect(withOtherCertificate).rejects.toThrow("Cannot renew: the presented client certificate does not match");
  });
});
