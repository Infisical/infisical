import { Knex } from "knex";

import {
  AccessScope,
  IdentityAuthMethod,
  OrgMembershipStatus,
  TableName,
} from "@app/db/schemas";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import {
  setupIntegration,
  setupRedis,
} from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto";
import { TIdentityAccessTokenJwtPayload } from "@app/services/identity-access-token/identity-access-token-types";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { MachineIdentitiesModule, TMachineIdentitiesDeps } from "../../module";

const AUTH_SECRET = "hot-path-secret";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

type TCounts = { queries: number; keyStore: Record<string, number> };

// Measured on the legacy identityAccessTokenServiceFactory before it was removed, except legacyClaimsCold. The domain
// service must not do more.
const LEGACY_BASELINE: Record<string, TCounts> = {
  cold: {
    queries: 3,
    keyStore: {
      getItemPrimary: 4,
      getItem: 2,
      setItemWithExpiryNX: 1,
      setItemWithExpiry: 2,
    },
  },
  warm: { queries: 0, keyStore: { getItemPrimary: 2, getItem: 2 } },
  usesLimitFirst: {
    queries: 3,
    keyStore: {
      getItemPrimary: 4,
      getItem: 2,
      setItemWithExpiryNX: 1,
      setItemWithExpiry: 2,
      decrementIfExists: 1,
    },
  },
  usesLimitWarm: {
    queries: 0,
    keyStore: { getItemPrimary: 2, getItem: 2, decrementIfExists: 1 },
  },
  usesLimitReseed: {
    queries: 3,
    keyStore: {
      getItemPrimary: 4,
      getItem: 2,
      setItemWithExpiryNX: 1,
      setItemWithExpiry: 3,
    },
  },
  trustedIpsCold: {
    queries: 3,
    keyStore: {
      getItemPrimary: 4,
      getItem: 2,
      setItemWithExpiryNX: 1,
      setItemWithExpiry: 2,
    },
  },
  trustedIpsWarm: { queries: 0, keyStore: { getItemPrimary: 2, getItem: 2 } },
  // Not measured: read off the legacy code, where a token signed before JWTs carried every claim also read its row
  // and its org.
  legacyClaimsCold: {
    queries: 5,
    keyStore: {
      getItemPrimary: 4,
      getItem: 2,
      setItemWithExpiryNX: 1,
      setItemWithExpiry: 2,
    },
  },
};

// Key store calls the domain makes on purpose beyond legacy. A reseed seeds with SET NX and then decrements, so
// concurrent first uses each take one use; legacy overwrote the counter and let them all through.
const DELIBERATE_EXTRA_KEY_STORE_CALLS: Record<string, number> = {
  usesLimitReseed: 1,
};

const total = (calls: Record<string, number>) =>
  Object.values(calls).reduce((sum, count) => sum + count, 0);

const countingKeyStore = (keyStore: TDomainKeyStore) => {
  const calls = new Map<string, number>();
  const counted = new Proxy(keyStore, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const name = String(property);
        calls.set(name, (calls.get(name) ?? 0) + 1);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { keyStore: counted, calls };
};

const measure = async <T>(
  db: Knex,
  calls: Map<string, number>,
  fn: () => Promise<T>,
): Promise<TCounts> => {
  calls.clear();
  let queries = 0;
  const listener = () => {
    queries += 1;
  };
  db.on("query", listener);
  try {
    await fn();
    return { queries, keyStore: Object.fromEntries(calls) };
  } finally {
    db.off("query", listener);
  }
};

const expectWithinBaseline = (name: string, measured: TCounts) => {
  const baseline = LEGACY_BASELINE[name];
  expect(measured.queries, `${name} queries`).toBeLessThanOrEqual(
    baseline.queries,
  );
  expect(
    total(measured.keyStore),
    `${name} key store calls`,
  ).toBeLessThanOrEqual(
    total(baseline.keyStore) + (DELIBERATE_EXTRA_KEY_STORE_CALLS[name] ?? 0),
  );
};

describe("AccessTokenService.validate hot path", () => {
  const h = setupIntegration();
  const redis = setupRedis();

  beforeAll(async () => {
    await crypto.initialize(async () => null);
  });

  const setup = async ({
    trustedIps,
  }: {
    trustedIps?: { ipAddress: string; type: string; prefix?: number }[];
  } = {}) => {
    const org = await h.factories.organization();
    const [identity] = await h
      .db(TableName.Identity)
      .insert({ name: "hot-path", orgId: org.id })
      .returning("*");
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: org.id,
      actorIdentityId: identity.id,
      status: OrgMembershipStatus.Accepted,
      isActive: true,
    });
    await h.db(TableName.IdentityTokenAuth).insert({
      identityId: identity.id,
      accessTokenTrustedIps: JSON.stringify(
        trustedIps ?? [
          { ipAddress: "0.0.0.0/0", type: "ipv4" },
          { ipAddress: "::/0", type: "ipv6" },
        ],
      ),
    });

    const { keyStore, calls } = countingKeyStore(await redis.newKeyStore());
    const { membershipService } = accessControlServices(h.db);
    const organizations = buildOrganizationsModule(h.db);
    const machineIdentities = new MachineIdentitiesModule({
      db: h.db,
      keyStore,
      membershipService,
      actorContextService: organizations.actorContextService,
      config: {
        authSecret: AUTH_SECRET,
        maxMachineIdentityTokenAgeSeconds: 7_776_000,
        legacyAccessTokenExpirationEnforcedAt: new Date(
          "2026-05-04T00:00:00.000Z",
        ),
      },
    } as unknown as TMachineIdentitiesDeps);
    const service = machineIdentities.accessTokenService;

    const issueInput = (accessTokenNumUsesLimit: number) => ({
      identityId: identity.id,
      identityName: identity.name,
      authMethod: IdentityAuthMethod.TOKEN_AUTH,
      orgId: org.id,
      rootOrgId: org.id,
      parentOrgId: org.id,
      subOrganizationId: null,
      policy: AccessTokenPolicy.restore({
        accessTokenTTL: 3600,
        accessTokenMaxTTL: 0,
        accessTokenNumUsesLimit,
        accessTokenPeriod: 0,
        accessTokenTrustedIps: [],
      }),
    });

    const issue = async (accessTokenNumUsesLimit = 0) => {
      const { accessToken } = await service.issue(
        issueInput(accessTokenNumUsesLimit),
      );
      return crypto
        .jwt()
        .verify(accessToken, AUTH_SECRET) as TIdentityAccessTokenJwtPayload;
    };

    // A row and a JWT with only the claims every token has carried.
    const issueLegacy = async () => {
      const { identityAccessToken } = await new TransactionRunner(
        h.db,
        () => ({}),
      ).run(({ tx }) =>
        service.within(tx).issuePersisted({ ...issueInput(0), name: "legacy" }),
      );
      const accessToken = crypto.jwt().sign(
        {
          identityId: identity.id,
          identityAccessTokenId: identityAccessToken.id,
          authTokenType: AuthTokenType.IDENTITY_ACCESS_TOKEN,
        },
        AUTH_SECRET,
        { expiresIn: 3600 },
      );
      return crypto
        .jwt()
        .verify(accessToken, AUTH_SECRET) as TIdentityAccessTokenJwtPayload;
    };

    const validate = (
      token: TIdentityAccessTokenJwtPayload,
      ipAddress = "10.1.2.3",
    ) => measure(h.db, calls, () => service.validate({ token, ipAddress }));

    return { validate, issue, issueLegacy, keyStore };
  };

  test("should do no more database and key store work than the legacy service", async () => {
    // Setup
    const results: Record<string, TCounts> = {};
    const plain = await setup();
    const token = await plain.issue();
    const limited = await setup();
    const limitedToken = await limited.issue(5);
    const reseeded = await setup();
    const reseededToken = await reseeded.issue(5);
    await reseeded.keyStore.deleteItem(
      `identity-token-uses-remaining:${reseededToken.identityId}:${reseededToken.jti}`,
    );
    const restricted = await setup({
      trustedIps: [{ ipAddress: "10.0.0.0", type: "ipv4", prefix: 8 }],
    });
    const restrictedToken = await restricted.issue();
    const legacy = await setup();
    const legacyToken = await legacy.issueLegacy();

    // Action
    results.cold = await plain.validate(token);
    results.warm = await plain.validate(token);
    results.usesLimitFirst = await limited.validate(limitedToken);
    results.usesLimitWarm = await limited.validate(limitedToken);
    results.usesLimitReseed = await reseeded.validate(reseededToken);
    results.trustedIpsCold = await restricted.validate(restrictedToken);
    results.trustedIpsWarm = await restricted.validate(restrictedToken);
    results.legacyClaimsCold = await legacy.validate(legacyToken);

    // Assert
    Object.entries(results).forEach(([name, measured]) =>
      expectWithinBaseline(name, measured),
    );
  });
});
