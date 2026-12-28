import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { crypto } from "@app/lib/crypto/cryptography";

import { ClientSecretUsageDebounceCache } from "../../data-access/client-secret-usage-debounce-cache";
import { LastLoginDebounceCache } from "../../data-access/last-login-debounce-cache";
import { LockoutCache } from "../../data-access/lockout-cache";
import { AccessTokenPolicy, TrustedIpsSubject } from "../../models/access-token-policy";
import { ClientSecret } from "../../models/client-secret";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { UniversalAuth } from "../../models/universal-auth";
import { LOCKOUT_DEFAULTS } from "../../testing/auth-method-factories";
import { buildAccessTokenService } from "../../testing/build-access-token-service";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { buildActor } from "../../testing/identity-services-fixture";
import { IdentityLoginService } from "../identity-login/service";
import { UniversalAuthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// A UUID, because FakeOrganizationsService parses the org row the real login service reads.
const ORG_ID = randomUUID();
const SALT_ROUNDS = 4;
const MAX_TOKEN_AGE = 7_776_000;
const CLIENT = { ipAddress: "203.0.113.7", userAgent: "cli" };
const LOCKED_MESSAGE = "This identity auth method is temporarily locked, please try again later";

const SETTINGS = {
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }],
  clientSecretTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }],
  ...LOCKOUT_DEFAULTS
};

const OPEN_IPS = AccessTokenPolicy.parseTrustedIps(SETTINGS.accessTokenTrustedIps, {
  isIpAllowlistingAllowed: true,
  subject: TrustedIpsSubject.ServiceToken
});

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

const build = async ({
  attached = false,
  policy = { accessTokenTTL: 3600, accessTokenMaxTTL: 7200 },
  clientSecretTrustedIps = OPEN_IPS,
  realTokens = false
}: {
  attached?: boolean;
  policy?: { accessTokenTTL: number; accessTokenMaxTTL: number };
  clientSecretTrustedIps?: typeof OPEN_IPS;
  realTokens?: boolean;
} = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const keyStore = new InMemoryKeyStore();
  const lockoutCache = new LockoutCache(keyStore);
  const fakeLogin = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  fakeLogin.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });

  const accessTokenService = buildAccessTokenService({
    ...admin.stores,
    authMethodTrustedIps: {
      findTrustedIpsByAuthMethod: async (identityId) => admin.stores.universalAuthStore.findTrustedIps(identityId)
    },
    keyStore,
    config: { maxMachineIdentityTokenAgeSeconds: MAX_TOKEN_AGE, legacyAccessTokenExpirationEnforcedAt: new Date(0) }
  });
  const identityLoginService = realTokens
    ? new IdentityLoginService({
        identityStore: admin.stores.identityStore,
        organizationsService: new FakeOrganizationsService(),
        membershipService: {
          findEffectiveOrgMembership: async () => ({ isActive: true }) as never,
          recordIdentityLogin: async () => {}
        },
        lastLoginDebounceCache: new LastLoginDebounceCache(keyStore),
        accessTokenService,
        config: { isTelemetryEnabled: false }
      } as never)
    : fakeLogin;

  const licenseService = new FakeLicenseService();
  const service = new UniversalAuthService({
    universalAuthStore: admin.stores.universalAuthStore,
    clientSecretStore: admin.stores.clientSecretStore,
    clientSecretUsageDebounceCache: new ClientSecretUsageDebounceCache(keyStore),
    lockoutCache,
    identityLoginService,
    authMethodAdminService: admin,
    accessTokenService: admin.accessTokenService,
    licenseService,
    config: { saltRounds: SALT_ROUNDS }
  });

  const identity = Identity.create({ name: "ua-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  let universalAuth: UniversalAuth | undefined;
  if (attached) {
    universalAuth = UniversalAuth.create({
      identityId: identity.id,
      policy: AccessTokenPolicy.create({
        ...policy,
        accessTokenNumUsesLimit: 0,
        accessTokenPeriod: 0,
        accessTokenTrustedIps: OPEN_IPS
      }),
      clientSecretTrustedIps,
      lockout: LOCKOUT_DEFAULTS
    });
    await admin.stores.universalAuthStore.insert(universalAuth);
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.UNIVERSAL_AUTH] : [] });

  const seedSecret = async ({
    numUsesLimit = 0,
    ttlSeconds = 0,
    createdAt
  }: { numUsesLimit?: number; ttlSeconds?: number; createdAt?: Date } = {}) => {
    const { clientSecret, secret } = await ClientSecret.generate({
      universalAuthId: (universalAuth as UniversalAuth).id,
      description: "ci",
      numUsesLimit,
      ttlSeconds,
      saltRounds: SALT_ROUNDS
    });
    await admin.stores.clientSecretStore.insert(clientSecret);
    if (createdAt) admin.stores.clientSecretStore.setCreatedAt(clientSecret.id, createdAt);
    return { clientSecret, secret };
  };

  const login = (clientSecret: string, ipAddress = CLIENT.ipAddress) =>
    service.login({
      clientId: (universalAuth as UniversalAuth).clientId,
      clientSecret,
      client: { ...CLIENT, ipAddress }
    });

  return {
    service,
    admin,
    licenseService,
    fakeLogin,
    accessTokenService,
    lockoutCache,
    identity,
    universalAuth: universalAuth as UniversalAuth,
    seedSecret,
    login
  };
};

describe("UniversalAuthService.login", () => {
  test("should issue a token for a matching secret and carry the secret in it", async () => {
    // Setup
    const { admin, fakeLogin, identity, seedSecret, login } = await build({ attached: true });
    const { clientSecret, secret } = await seedSecret();

    // Action
    const result = await login(secret);

    // Assert
    expect(result.identity.id).toBe(identity.id);
    expect(result.clientSecret.id).toBe(clientSecret.id);
    expect(admin.accessTokenService.issued[0].input).toMatchObject({
      identityId: identity.id,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      clientSecretId: clientSecret.id
    });
    expect(fakeLogin.recordedLogins).toEqual([
      { identityId: identity.id, authMethod: IdentityAuthMethod.UNIVERSAL_AUTH }
    ]);
  });

  test("should refuse an unknown client ID", async () => {
    // Setup
    const { service } = await build({ attached: true });

    // Action
    const result = service.login({ clientId: "unknown", clientSecret: "secret", client: CLIENT });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "AuthenticationRefusedError",
      message: "Invalid credentials",
      details: { reasonCode: "client_id_not_found" }
    });
  });

  test("should refuse a caller outside the client secret trusted IPs before checking the secret", async () => {
    // Setup
    const { admin, seedSecret, login } = await build({
      attached: true,
      clientSecretTrustedIps: AccessTokenPolicy.parseTrustedIps([{ ipAddress: "10.0.0.0/8" }], {
        isIpAllowlistingAllowed: true,
        subject: TrustedIpsSubject.ServiceToken
      })
    });
    const { secret } = await seedSecret();

    // Action
    const result = login(secret);

    // Assert
    await expect(result).rejects.toMatchObject({ name: "PermissionDeniedError" });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should lock after the threshold of wrong secrets and refuse even the right one", async () => {
    // Setup
    const { admin, seedSecret, login } = await build({ attached: true });
    const { secret } = await seedSecret();

    // Action
    const refusals: unknown[] = [];
    for (let attempt = 0; attempt < LOCKOUT_DEFAULTS.lockoutThreshold; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      refusals.push(await login("wrong-secret").catch((error: unknown) => error));
    }
    const locked = await login(secret).catch((error: unknown) => error);

    // Assert
    refusals.forEach((refusal) => expect(refusal).toMatchObject({ details: { reasonCode: "invalid_client_secret" } }));
    expect(locked).toMatchObject({ message: LOCKED_MESSAGE, details: { reasonCode: "temporarily_locked" } });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should reset the failure count once the right secret logs in", async () => {
    // Setup
    const { seedSecret, login, lockoutCache, universalAuth } = await build({ attached: true });
    const { secret } = await seedSecret();
    await login("wrong-secret").catch(() => undefined);

    // Action
    await login(secret);

    // Assert
    expect(await lockoutCache.find(universalAuth.lockoutSelector)).toBeUndefined();
  });

  test("should refuse and revoke an expired secret", async () => {
    // Setup
    const { admin, seedSecret, login } = await build({ attached: true });
    const { clientSecret, secret } = await seedSecret({ ttlSeconds: 60, createdAt: new Date(Date.now() - 120_000) });

    // Action
    const result = login(secret);

    // Assert
    await expect(result).rejects.toMatchObject({
      message: "Access denied due to expired client secret",
      details: { reasonCode: "client_secret_expired" }
    });
    expect(
      (
        await admin.stores.clientSecretStore.findById({
          id: clientSecret.id,
          universalAuthId: clientSecret.identityUAId
        })
      )?.isRevoked
    ).toBe(true);
  });

  test("should count every use of a limited secret and refuse it once used up", async () => {
    // Setup
    const { seedSecret, login } = await build({ attached: true });
    const { secret } = await seedSecret({ numUsesLimit: 2 });

    // Action
    await login(secret);
    await login(secret);
    const third = login(secret);

    // Assert
    await expect(third).rejects.toMatchObject({ details: { reasonCode: "client_secret_usage_limit_reached" } });
  });

  test("should cap a token with no TTL at the maximum machine identity token age", async () => {
    // Setup
    const { seedSecret, login } = await build({
      attached: true,
      realTokens: true,
      policy: { accessTokenTTL: 0, accessTokenMaxTTL: 0 }
    });
    const { secret } = await seedSecret();

    // Action
    const { accessToken } = await login(secret);

    // Assert
    const claims = crypto.jwt().decode(accessToken) as { iat: number; exp: number };
    expect(claims.exp - claims.iat).toBe(MAX_TOKEN_AGE);
  });
});

describe("UniversalAuthService.attach", () => {
  test("should store the config, emit the change and check EditAuth", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const attached = await service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    expect(attached).toMatchObject({ identityId: identity.id, orgId: ORG_ID, lockoutThreshold: 3 });
    expect(await admin.stores.universalAuthStore.findByIdentityId(identity.id)).not.toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({
      change: IdentityAuthMethodChange.Added,
      authMethod: "universal-auth"
    });
  });

  test("should refuse an identity that already has Universal Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: true });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add universal auth to already configured identity"
    });
  });
});

describe("UniversalAuthService.update", () => {
  test("should refuse tokens issued before from an IP the new access token trusted IPs leave out", async () => {
    // Setup
    const { service, admin, accessTokenService, identity, seedSecret, login } = await build({
      attached: true,
      realTokens: true
    });
    const { secret } = await seedSecret();
    const { accessToken } = await login(secret);
    const token = crypto.jwt().decode(accessToken) as never;

    // Action
    await service.update({
      actor: buildActor(),
      identityId: identity.id,
      accessTokenTrustedIps: [{ ipAddress: "10.0.0.0/24" }]
    });

    // Assert
    expect((await admin.stores.universalAuthStore.findByIdentityId(identity.id))?.policy.toJSON()).toMatchObject({
      accessTokenTTL: 3600,
      accessTokenTrustedIps: [{ ipAddress: "10.0.0.0", prefix: 24 }]
    });
    await expect(accessTokenService.validate({ token, ipAddress: "192.168.1.1" })).rejects.toMatchObject({
      name: "PermissionDeniedError"
    });
    await expect(accessTokenService.validate({ token, ipAddress: "10.0.0.7" })).resolves.toBeDefined();
  });

  test("should answer not found for an identity without Universal Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 60 });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: `Failed to find universal auth for identity with ID ${identity.id}`
    });
  });
});

describe("UniversalAuthService.get", () => {
  test("should answer not found for an identity without Universal Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: `Failed to find universal auth for identity with ID ${identity.id}`
    });
  });
});

describe("UniversalAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(await admin.stores.universalAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });
});

describe("UniversalAuthService.createClientSecret", () => {
  test("should refuse a client secret past the plan's per-identity limit and store nothing", async () => {
    // Setup
    const { service, admin, licenseService, identity, universalAuth } = await build({ attached: true });
    licenseService.setPlan(ORG_ID, { platformUniversalAuthClientSecretsPerIdentityLimit: 1 });
    const create = () =>
      service.createClientSecret({
        actor: buildActor(),
        identityId: identity.id,
        description: "ci",
        numUsesLimit: 0,
        ttl: 0
      });
    await create();

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toThrow(
      "Machine identity 'ua-identity' already has the maximum of 1 client secrets. Revoke client secrets you no longer use before creating another."
    );
    expect(await admin.stores.clientSecretStore.listActive({ universalAuthId: universalAuth.id })).toHaveLength(1);
  });

  test("should return the secret once, store only its hash and emit it as a credential", async () => {
    // Setup
    const { service, admin, identity, login } = await build({ attached: true });

    // Action
    const created = await service.createClientSecret({
      actor: buildActor(),
      identityId: identity.id,
      description: "deploy",
      numUsesLimit: 0,
      ttl: 0
    });

    // Assert
    expect(created.clientSecretData).not.toHaveProperty("clientSecret");
    expect(created.clientSecretData.clientSecretHash).not.toBe(created.clientSecret);
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.CreateToken }]);
    expect(admin.emitted[0].data).toMatchObject({
      change: IdentityAuthMethodChange.CredentialAdded,
      credentialId: created.clientSecretData.id,
      credentialName: "deploy"
    });
    await expect(login(created.clientSecret)).resolves.toBeDefined();
  });
});

describe("UniversalAuthService.listClientSecrets", () => {
  test("should list only the secrets that are not revoked", async () => {
    // Setup
    const { service, admin, identity, seedSecret } = await build({ attached: true });
    const { clientSecret: active } = await seedSecret();
    const { clientSecret: revoked } = await seedSecret();
    revoked.revoke();
    await admin.stores.clientSecretStore.update(revoked);

    // Action
    const { clientSecrets } = await service.listClientSecrets({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(clientSecrets.map((secret) => secret.id)).toEqual([active.id]);
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.GetToken }]);
  });
});

describe("UniversalAuthService.getClientSecret", () => {
  test("should answer a secret of another identity as not found", async () => {
    // Setup
    const { service, identity } = await build({ attached: true });
    const other = await build({ attached: true });
    const { clientSecret } = await other.seedSecret();

    // Action
    const result = service.getClientSecret({
      actor: buildActor(),
      identityId: identity.id,
      clientSecretId: clientSecret.id
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: `Failed to find identity with ID ${identity.id}`
    });
  });
});

describe("UniversalAuthService.revokeClientSecret", () => {
  test("should revoke the secret's tokens, flag it and refuse it at login", async () => {
    // Setup
    const { service, admin, identity, seedSecret, login } = await build({ attached: true });
    const { clientSecret, secret } = await seedSecret();

    // Action
    const revoked = await service.revokeClientSecret({
      actor: buildActor(),
      identityId: identity.id,
      clientSecretId: clientSecret.id
    });

    // Assert
    expect(revoked.isClientSecretRevoked).toBe(true);
    expect(admin.accessTokenService.revokedClientSecrets).toEqual([
      { identityId: identity.id, clientSecretId: clientSecret.id }
    ]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.CredentialRevoked });
    await expect(login(secret)).rejects.toMatchObject({ details: { reasonCode: "invalid_client_secret" } });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.DeleteToken }]);
  });

  test("should leave the secret working when the actor may not delete the identity's tokens", async () => {
    // Setup
    const { service, admin, identity, seedSecret, login } = await build({ attached: true });
    const { clientSecret, secret } = await seedSecret();
    admin.refusedActions.add(OrgPermissionIdentityActions.DeleteToken);

    // Action
    const result = service.revokeClientSecret({
      actor: buildActor(),
      identityId: identity.id,
      clientSecretId: clientSecret.id
    });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "PermissionDeniedError" });
    const stored = await admin.stores.clientSecretStore.findById({
      id: clientSecret.id,
      universalAuthId: clientSecret.identityUAId
    });
    expect(stored?.isRevoked).toBe(false);
    expect(admin.accessTokenService.revokedClientSecrets).toEqual([]);
    expect(admin.emitted).toEqual([]);
    await expect(login(secret)).resolves.toBeDefined();
  });
});

describe("UniversalAuthService.clearLockouts", () => {
  test("should clear a running lockout so the right secret logs in again", async () => {
    // Setup
    const { service, admin, identity, seedSecret, login } = await build({ attached: true });
    const { secret } = await seedSecret();
    for (let attempt = 0; attempt < LOCKOUT_DEFAULTS.lockoutThreshold; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      await login("wrong-secret").catch(() => undefined);
    }

    // Action
    const cleared = await service.clearLockouts({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(cleared).toEqual({ deleted: 1, identityId: identity.id, orgId: ORG_ID });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Edit }]);
    await expect(login(secret)).resolves.toBeDefined();
  });
});

describe("UniversalAuthService.clientIdExists", () => {
  test("should find a configured client ID and no other", async () => {
    // Setup
    const { service, universalAuth } = await build({ attached: true });

    // Action
    const found = await service.clientIdExists(universalAuth.clientId);
    const missing = await service.clientIdExists("unknown");

    // Assert
    expect(found).toBe(true);
    expect(missing).toBe(false);
  });
});

describe("UniversalAuthService.pruneExpiredClientSecrets", () => {
  test("should delete expired secrets and keep the rest", async () => {
    // Setup
    const { service, admin, seedSecret } = await build({ attached: true });
    const { clientSecret: expired } = await seedSecret({ ttlSeconds: 60, createdAt: new Date(Date.now() - 120_000) });
    const { clientSecret: live } = await seedSecret();

    // Action
    const deleted = await service.pruneExpiredClientSecrets();

    // Assert
    expect(deleted).toBe(1);
    expect(
      await admin.stores.clientSecretStore.findById({ id: expired.id, universalAuthId: expired.identityUAId })
    ).toBeNull();
    expect(
      await admin.stores.clientSecretStore.findById({ id: live.id, universalAuthId: live.identityUAId })
    ).not.toBeNull();
  });
});
