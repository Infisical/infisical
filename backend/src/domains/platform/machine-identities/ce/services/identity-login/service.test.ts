import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { AuthAttemptAuthResult, recordAuthAttemptMetric } from "@app/lib/telemetry/metrics";

import { LastLoginDebounceCache } from "../../data-access/last-login-debounce-cache";
import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { FakeAccessTokenService } from "../../testing/fake-access-token-service";
import { InMemoryIdentityStore } from "../../testing/in-memory-identity-store";
import { IdentityLoginService } from "./service";

const { logWarn } = vi.hoisted(() => ({ logWarn: vi.fn() }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: logWarn, error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/telemetry/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/telemetry/metrics")>()),
  recordAuthAttemptMetric: vi.fn(),
  authAttemptCounter: { add: vi.fn() }
}));

const ROOT_ORG_ID = randomUUID();
const SUB_ORG_ID = randomUUID();

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const client = { ipAddress: "203.0.113.7", userAgent: "cli" };

const build = () => {
  const identityStore = new InMemoryIdentityStore();
  const organizationsService = new FakeOrganizationsService();
  organizationsService.orgs.set(SUB_ORG_ID, { rootOrgId: ROOT_ORG_ID, parentOrgId: ROOT_ORG_ID, slug: "child" });
  organizationsService.subOrgsBySlug.set(
    ROOT_ORG_ID,
    new Map([
      [
        "child",
        {
          id: SUB_ORG_ID,
          name: "Child",
          slug: "child",
          rootOrgId: ROOT_ORG_ID,
          parentOrgId: ROOT_ORG_ID,
          createdAt: new Date(),
          updatedAt: new Date()
        }
      ]
    ])
  );
  const membershipService = {
    findEffectiveOrgMembership: vi.fn(async () => ({ isActive: true }) as never),
    recordIdentityLogin: vi.fn(async () => {})
  };
  const accessTokenService = new FakeAccessTokenService();
  const lastLoginDebounceCache = new LastLoginDebounceCache(new InMemoryKeyStore());
  const service = new IdentityLoginService({
    identityStore,
    organizationsService,
    membershipService,
    lastLoginDebounceCache,
    accessTokenService,
    config: { isTelemetryEnabled: false }
  });
  const seedIdentity = async (orgId = ROOT_ORG_ID, { isDisabled = false }: { isDisabled?: boolean } = {}) => {
    const identity = Identity.create({ name: "ci", orgId, isDisabled });
    await identityStore.insert(identity);
    return identity;
  };
  return { service, membershipService, accessTokenService, lastLoginDebounceCache, seedIdentity };
};

const login = (
  service: IdentityLoginService,
  identityId: string,
  overrides: Partial<Parameters<IdentityLoginService["login"]>[0]> = {}
) =>
  service.login({
    identityId,
    authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
    policy,
    client,
    verify: async () => ({ clientSecretId: "secret-1" }),
    ...overrides
  });

describe("IdentityLoginService.login", () => {
  test("should issue a token scoped to the identity's own org and record the login once per debounce window", async () => {
    // Setup
    const { service, membershipService, accessTokenService, seedIdentity } = build();
    const identity = await seedIdentity();

    // Action
    const first = await login(service, identity.id);
    await login(service, identity.id);

    // Assert
    expect(first.identity.id).toBe(identity.id);
    expect(accessTokenService.issued[0].input).toMatchObject({
      identityId: identity.id,
      orgId: ROOT_ORG_ID,
      rootOrgId: ROOT_ORG_ID,
      parentOrgId: ROOT_ORG_ID,
      subOrganizationId: null,
      clientSecretId: "secret-1"
    });
    expect(membershipService.recordIdentityLogin).toHaveBeenCalledTimes(1);
    expect(membershipService.recordIdentityLogin).toHaveBeenCalledWith({
      identityId: identity.id,
      orgId: ROOT_ORG_ID,
      projectId: null,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH
    });
    expect(recordAuthAttemptMetric).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: AuthAttemptAuthResult.SUCCESS, orgId: ROOT_ORG_ID })
    );
  });

  test("should refuse an unknown identity without running verify", async () => {
    // Setup
    const { service } = build();
    const verify = vi.fn(async () => ({}));

    // Action
    const refused = login(service, "missing-identity", { verify });

    // Assert
    await expect(refused).rejects.toMatchObject({ name: "AuthenticationRefusedError", message: "Identity not found" });
    expect(verify).not.toHaveBeenCalled();
  });

  test("should scope to a sub-org of the root the identity is a member of", async () => {
    // Setup
    const { service, accessTokenService, seedIdentity } = build();
    const identity = await seedIdentity();

    // Action
    await login(service, identity.id, { organizationSlug: "child" });

    // Assert
    expect(accessTokenService.issued[0].input).toMatchObject({
      orgId: SUB_ORG_ID,
      rootOrgId: ROOT_ORG_ID,
      parentOrgId: ROOT_ORG_ID,
      subOrganizationId: SUB_ORG_ID
    });
  });

  test("should keep a sub-org identity in its own org whatever slug it names", async () => {
    // Setup
    const { service, accessTokenService, seedIdentity } = build();
    const identity = await seedIdentity(SUB_ORG_ID);

    // Action
    await login(service, identity.id, { organizationSlug: "elsewhere" });

    // Assert
    expect(accessTokenService.issued[0].input).toMatchObject({
      orgId: SUB_ORG_ID,
      rootOrgId: ROOT_ORG_ID,
      subOrganizationId: SUB_ORG_ID
    });
  });

  test("should refuse a sub-org the identity is not a member of before onAuthorized runs", async () => {
    // Setup
    const { service, membershipService, accessTokenService, seedIdentity } = build();
    const identity = await seedIdentity();
    membershipService.findEffectiveOrgMembership.mockResolvedValueOnce(null as never);
    const onAuthorized = vi.fn(async () => {});

    // Action
    const refused = login(service, identity.id, { organizationSlug: "child", verify: async () => ({ onAuthorized }) });

    // Assert
    await expect(refused).rejects.toMatchObject({
      message: "Identity not authorized to access sub organization child",
      details: { reasonCode: "sub_org_unauthorized", identityId: identity.id, orgId: ROOT_ORG_ID, identityName: "ci" }
    });
    expect(onAuthorized).not.toHaveBeenCalled();
    expect(accessTokenService.issued).toHaveLength(0);
    expect(membershipService.recordIdentityLogin).not.toHaveBeenCalled();
    expect(recordAuthAttemptMetric).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: AuthAttemptAuthResult.FAILURE })
    );
  });

  test("should refuse a disabled identity after verify runs and before a use or a login is recorded", async () => {
    // Setup
    const { service, membershipService, accessTokenService, seedIdentity } = build();
    const identity = await seedIdentity(ROOT_ORG_ID, { isDisabled: true });
    const onAuthorized = vi.fn(async () => {});
    const verify = vi.fn(async () => ({ onAuthorized }));

    // Action
    const refused = login(service, identity.id, { verify });

    // Assert
    await expect(refused).rejects.toMatchObject({
      message: "Failed to authenticate: this machine identity is disabled. Ask an admin to enable it.",
      details: { reasonCode: "identity_disabled", identityId: identity.id, orgId: ROOT_ORG_ID, identityName: "ci" }
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(onAuthorized).not.toHaveBeenCalled();
    expect(accessTokenService.issued).toHaveLength(0);
    expect(membershipService.recordIdentityLogin).not.toHaveBeenCalled();
    expect(recordAuthAttemptMetric).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: AuthAttemptAuthResult.FAILURE })
    );
  });

  test("should answer an unknown sub-org slug with the noun the method names it by", async () => {
    // Setup
    const { service, seedIdentity } = build();
    const identity = await seedIdentity();

    // Action
    const bySlug = login(service, identity.id, { organizationSlug: "missing" });
    const byName = login(service, identity.id, { organizationSlug: "missing", subOrganizationNoun: "name" });

    // Assert
    await expect(bySlug).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "Sub organization with slug missing not found"
    });
    await expect(byName).rejects.toMatchObject({ message: "Sub organization with name missing not found" });
  });

  test("should run onAuthorized after the scope resolves and before the token is issued", async () => {
    // Setup
    const { service, accessTokenService, seedIdentity } = build();
    const identity = await seedIdentity();
    let issuedWhenAuthorized: number | undefined;
    const onAuthorized = vi.fn(async () => {
      issuedWhenAuthorized = accessTokenService.issued.length;
    });

    // Action
    await login(service, identity.id, { organizationSlug: "child", verify: async () => ({ onAuthorized }) });

    // Assert
    expect(onAuthorized).toHaveBeenCalledTimes(1);
    expect(issuedWhenAuthorized).toBe(0);
    expect(accessTokenService.issued).toHaveLength(1);
  });

  test("should still issue the token when the last login write fails after onAuthorized committed", async () => {
    // Setup
    const { service, membershipService, accessTokenService, seedIdentity } = build();
    const identity = await seedIdentity();
    membershipService.recordIdentityLogin.mockRejectedValueOnce(new Error("connection terminated"));
    const onAuthorized = vi.fn(async () => {});

    // Action
    const issued = await login(service, identity.id, { verify: async () => ({ onAuthorized }) });

    // Assert
    expect(issued.identity.id).toBe(identity.id);
    expect(onAuthorized).toHaveBeenCalledTimes(1);
    expect(membershipService.recordIdentityLogin).toHaveBeenCalledTimes(1);
    expect(accessTokenService.issued).toHaveLength(1);
    expect(recordAuthAttemptMetric).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: AuthAttemptAuthResult.SUCCESS })
    );
  });

  test("should still issue the token when the last login debounce claim fails", async () => {
    // Setup
    const { service, membershipService, accessTokenService, lastLoginDebounceCache, seedIdentity } = build();
    const identity = await seedIdentity();
    vi.spyOn(lastLoginDebounceCache, "claim").mockRejectedValueOnce(new Error("redis unavailable"));

    // Action
    const issued = await login(service, identity.id);

    // Assert
    expect(issued.identity.id).toBe(identity.id);
    expect(membershipService.recordIdentityLogin).not.toHaveBeenCalled();
    expect(accessTokenService.issued).toHaveLength(1);
  });
});

describe("IdentityLoginService.recordLogin", () => {
  test("should resolve when the last login write fails, so a committed Token Auth token is still returned", async () => {
    // Setup
    const { service, membershipService, seedIdentity } = build();
    const identity = await seedIdentity();
    membershipService.recordIdentityLogin.mockRejectedValueOnce(new Error("connection terminated"));

    // Action
    const recorded = service.recordLogin({ identity, authMethod: IdentityAuthMethod.TOKEN_AUTH });

    // Assert
    await expect(recorded).resolves.toBeUndefined();
    expect(membershipService.recordIdentityLogin).toHaveBeenCalledWith(
      expect.objectContaining({ identityId: identity.id, authMethod: IdentityAuthMethod.TOKEN_AUTH })
    );
    expect(logWarn).toHaveBeenCalledWith(expect.any(Error), expect.stringContaining(identity.id));
  });
});

describe("IdentityLoginService.resolveScope", () => {
  test("should resolve the scope a token issued outside login carries", async () => {
    // Setup
    const { service, seedIdentity } = build();
    const identity = await seedIdentity();

    // Action
    const own = await service.resolveScope({ identity });
    const sub = await service.resolveScope({ identity, organizationSlug: "child" });

    // Assert
    expect(own).toEqual({
      orgId: ROOT_ORG_ID,
      rootOrgId: ROOT_ORG_ID,
      parentOrgId: ROOT_ORG_ID,
      subOrganizationId: null
    });
    expect(sub).toEqual({
      orgId: SUB_ORG_ID,
      rootOrgId: ROOT_ORG_ID,
      parentOrgId: ROOT_ORG_ID,
      subOrganizationId: SUB_ORG_ID
    });
  });
});
