import { AccessScope, IdentityAuthMethod, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { setupIntegration, setupRedis } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions/legacy-transaction";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { crypto } from "@app/lib/crypto";
import { TIdentityAccessTokenJwtPayload } from "@app/services/identity-access-token/identity-access-token-types";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { MachineIdentitiesModule, TMachineIdentitiesDeps } from "../../module";

const AUTH_SECRET = "access-token-service-secret";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

class CallerFailed extends Error {}

describe("AccessTokenService on Postgres and Redis", () => {
  const h = setupIntegration();
  const redis = setupRedis();

  beforeAll(async () => {
    await crypto.initialize(async () => null);
  });

  const setup = async () => {
    const org = await h.factories.organization();
    const [identity] = await h.db(TableName.Identity).insert({ name: "service-test", orgId: org.id }).returning("*");
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: org.id,
      actorIdentityId: identity.id,
      status: OrgMembershipStatus.Accepted,
      isActive: true
    });
    await h.db(TableName.IdentityTokenAuth).insert({
      identityId: identity.id,
      accessTokenTrustedIps: JSON.stringify([
        { ipAddress: "0.0.0.0/0", type: "ipv4" },
        { ipAddress: "::/0", type: "ipv6" }
      ])
    });

    const keyStore = await redis.newKeyStore();
    const machineIdentities = new MachineIdentitiesModule({
      db: h.db,
      keyStore,
      membershipService: accessControlServices(h.db).membershipService,
      actorContextService: buildOrganizationsModule(h.db).actorContextService,
      config: {
        authSecret: AUTH_SECRET,
        maxMachineIdentityTokenAgeSeconds: 7_776_000,
        legacyAccessTokenExpirationEnforcedAt: new Date("2026-05-04T00:00:00.000Z")
      }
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
        accessTokenTrustedIps: []
      })
    });

    const issue = async (accessTokenNumUsesLimit = 0) => {
      const { accessToken } = await service.issue(issueInput(accessTokenNumUsesLimit));
      return crypto.jwt().verify(accessToken, AUTH_SECRET) as TIdentityAccessTokenJwtPayload;
    };

    // How a legacy service calls in: its own Knex transaction, sealed.
    const inLegacyTransaction = (work: (tx: ReturnType<typeof sealKnexTransaction>) => Promise<unknown>) =>
      h.db.transaction(async (trx) => {
        await work(sealKnexTransaction(trx));
        throw new CallerFailed("caller failed after the write");
      });

    return { identity, service, keyStore, issueInput, issue, inLegacyTransaction };
  };

  test("should roll back a revocation marker with the caller's transaction", async () => {
    // Setup
    const { identity, service, issue, inLegacyTransaction } = await setup();
    const token = await issue();

    // Action
    const result = inLegacyTransaction((tx) => service.within(tx).insertIdentityRevocation(identity.id));

    // Assert
    await expect(result).rejects.toThrow(CallerFailed);
    expect(await h.db(TableName.IdentityAccessTokenRevocation).where({ identityId: identity.id })).toEqual([]);
    await expect(service.validate({ token, ipAddress: "10.1.2.3" })).resolves.toMatchObject({
      identityId: identity.id
    });
  });

  test("should roll back a persisted token with the caller's transaction and seed no counter", async () => {
    // Setup
    const { identity, service, keyStore, issueInput, inLegacyTransaction } = await setup();
    let tokenId: string | undefined;

    // Action
    const result = inLegacyTransaction(async (tx) => {
      const { identityAccessToken } = await service
        .within(tx)
        .issuePersisted({ ...issueInput(5), name: "rolled back" });
      tokenId = identityAccessToken.id;
    });

    // Assert
    await expect(result).rejects.toThrow(CallerFailed);
    expect(await h.db(TableName.IdentityAccessToken).where({ identityId: identity.id })).toEqual([]);
    expect(await keyStore.getItem(`identity-token-uses-remaining:${identity.id}:${tokenId}`)).toBeNull();
  });

  test("should keep a revocation marker the caller's transaction commits", async () => {
    // Setup
    const { identity, service, issue } = await setup();
    const token = await issue();

    // Action
    await h.db.transaction(async (trx) => {
      await service.within(sealKnexTransaction(trx)).insertIdentityRevocation(identity.id);
    });
    await service.bumpRevocationVersion(identity.id);

    // Assert
    await expect(service.validate({ token, ipAddress: "10.1.2.3" })).rejects.toThrow(
      "identity tokens have been revoked"
    );
  });

  test("should let exactly the usage limit of concurrent requests through", async () => {
    // Setup
    const { service, issue } = await setup();
    const limit = 5;
    const token = await issue(limit);

    // Action
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => service.validate({ token, ipAddress: "10.1.2.3" }))
    );

    // Assert
    const accepted = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(accepted).toHaveLength(limit);
    refused.forEach((result) => expect(String(result.reason)).toContain("usage limit reached"));
  });

  test("should prune expired tokens and revocation markers", async () => {
    // Setup
    const { identity, service, issueInput } = await setup();
    await h.db.transaction(async (trx) => {
      await service.within(sealKnexTransaction(trx)).issuePersisted({ ...issueInput(0), name: "expired" });
    });
    await h
      .db(TableName.IdentityAccessToken)
      .where({ identityId: identity.id })
      .update({ createdAt: new Date(Date.now() - 2 * 3600 * 1000) });
    await h.db(TableName.IdentityAccessTokenRevocation).insert({
      id: identity.id,
      identityId: identity.id,
      revokedAt: new Date(Date.now() - 2000),
      expiresAt: new Date(Date.now() - 1000)
    });

    // Action
    await service.pruneExpiredTokens();
    await service.pruneExpiredRevocations();

    // Assert
    expect(await h.db(TableName.IdentityAccessToken).where({ identityId: identity.id })).toEqual([]);
    expect(await h.db(TableName.IdentityAccessTokenRevocation).where({ identityId: identity.id })).toEqual([]);
  });
});
