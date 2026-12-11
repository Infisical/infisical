import { expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";

import { identityTokenAuthServiceFactory } from "./identity-token-auth-service";

const orgA = { id: "org-a", name: "tenant-a", slug: "tenant-a", rootOrgId: null, parentOrgId: null };
const orgB = { id: "org-b", name: "tenant-b", slug: "tenant-b", rootOrgId: null, parentOrgId: null };

const identity = {
  id: "identity-1",
  name: "server-console",
  orgId: "org-a",
  projectId: null,
  authMethods: [IdentityAuthMethod.TOKEN_AUTH]
};

const actor = {
  type: ActorType.IDENTITY,
  id: "identity-1",
  authMethod: null,
  orgId: "org-a",
  rootOrgId: "org-a",
  parentOrgId: "org-a",
  principal: { type: ActorType.IDENTITY, id: "identity-1", name: "server-console", isInstanceAdmin: true },
  org: {
    id: "org-a",
    name: "tenant-a",
    rootOrgId: "org-a",
    parentOrgId: "org-a",
    shouldUseNewPrivilegeSystem: true,
    ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
  }
} as never;

type TOrgFixture = {
  id: string;
  name: string;
  slug: string;
  rootOrgId: string | null;
  parentOrgId: string | null;
};

const makeService = ({
  isMember = true,
  identityId = "identity-1",
  subOrg,
  rootOrg = orgB
}: {
  isMember?: boolean;
  identityId?: string;
  subOrg?: TOrgFixture | null;
  rootOrg?: TOrgFixture | null;
} = {}) => {
  const issueIdentityAccessToken = vi.fn().mockResolvedValue({
    accessToken: "token",
    identityAccessToken: { id: "token-1" }
  });
  const service = identityTokenAuthServiceFactory({
    identityTokenAuthDAL: {
      findOne: vi.fn().mockResolvedValue({
        identityId: "identity-1",
        accessTokenTTL: 3600,
        accessTokenMaxTTL: 3600,
        accessTokenNumUsesLimit: 0,
        accessTokenTrustedIps: JSON.stringify([{ ipAddress: "0.0.0.0/0" }])
      }),
      transaction: vi.fn(async (cb: (tx: object) => unknown) => cb({}))
    },
    membershipIdentityDAL: {
      getIdentityById: vi.fn().mockResolvedValue({ identity: { ...identity, id: identityId }, scopeOrgId: "org-a" }),
      update: vi.fn()
    },
    keyStore: { setItemWithExpiryNX: vi.fn().mockResolvedValue(false) },
    identityAccessTokenService: { issueIdentityAccessToken },
    licenseService: {},
    instanceConfigService: { isInstanceAdminIdentity: vi.fn().mockResolvedValue(false) },
    orgDAL: {
      findById: vi.fn(async (id: string) => {
        if (id === "org-b") return orgB;
        if (subOrg && id === subOrg.id) return subOrg;
        return orgA;
      }),
      findOne: vi.fn(async (filter: { rootOrgId?: string | null; slug?: string }) => {
        if (filter.rootOrgId === "org-a") return subOrg ?? undefined;
        if (filter.rootOrgId === null) return rootOrg && rootOrg.rootOrgId === null ? rootOrg : undefined;
        return undefined;
      }),
      findEffectiveOrgMembership: vi.fn().mockResolvedValue(isMember ? { id: "membership-b" } : undefined)
    },
    orgPermissionService: {
      getOrgPermission: vi.fn().mockResolvedValue({ assert: vi.fn() })
    },
    projectPermissionService: {},
    secretsPermissionService: {},
    actorGrantsService: {},
    eventEmitter: { emit: vi.fn().mockResolvedValue(undefined) }
  } as never);

  return { service, issueIdentityAccessToken };
};

test("a server console identity mints a token for another root organization", async () => {
  const { service, issueIdentityAccessToken } = makeService();

  const result = await service.createTokenAuthToken({
    identityId: "identity-1",
    actor,
    name: "tenant-b",
    isActorSuperAdmin: true,
    organizationSlug: "tenant-b"
  });

  expect(issueIdentityAccessToken).toHaveBeenCalledWith(
    expect.objectContaining({
      orgId: "org-b",
      rootOrgId: "org-b",
      parentOrgId: "org-b",
      subOrganizationId: null
    })
  );
  expect(result.orgId).toBe("org-b");
  expect(result.orgName).toBe("tenant-b");
});

test("a non-admin actor cannot mint a token for another root organization", async () => {
  const { service } = makeService();

  await expect(
    service.createTokenAuthToken({
      identityId: "identity-1",
      actor,
      name: "tenant-b",
      isActorSuperAdmin: false,
      organizationSlug: "tenant-b"
    })
  ).rejects.toThrow("Sub organization with slug tenant-b not found");
});

test("the identity needs a membership in the target root organization", async () => {
  const { service } = makeService({ isMember: false });

  await expect(
    service.createTokenAuthToken({
      identityId: "identity-1",
      actor,
      name: "tenant-b",
      isActorSuperAdmin: true,
      organizationSlug: "tenant-b"
    })
  ).rejects.toThrow("Identity not authorized to access organization tenant-b");
});

test("a user server admin cannot scope another identity to a root organization", async () => {
  const { service } = makeService();
  const userActor = {
    ...(actor as object),
    type: ActorType.USER,
    id: "user-1",
    principal: {
      type: ActorType.USER,
      id: "user-1",
      username: "admin",
      email: "admin@example.com",
      authMethod: null,
      isSuperAdmin: true
    }
  } as never;

  await expect(
    service.createTokenAuthToken({
      identityId: "identity-1",
      actor: userActor,
      name: "tenant-b",
      isActorSuperAdmin: true,
      organizationSlug: "tenant-b"
    })
  ).rejects.toThrow("Sub organization with slug tenant-b not found");
});

test("an instance admin identity cannot scope another identity to a root organization", async () => {
  const { service } = makeService({ identityId: "identity-2" });

  await expect(
    service.createTokenAuthToken({
      identityId: "identity-2",
      actor,
      name: "tenant-b",
      isActorSuperAdmin: true,
      organizationSlug: "tenant-b"
    })
  ).rejects.toThrow("Sub organization with slug tenant-b not found");
});

test("a sub-organization of the home root organization keeps precedence", async () => {
  const subOrg = { id: "sub-1", name: "sub", slug: "tenant-b", rootOrgId: "org-a", parentOrgId: "org-a" };
  const { service, issueIdentityAccessToken } = makeService({ subOrg });

  await service.createTokenAuthToken({
    identityId: "identity-1",
    actor,
    name: "tenant-b",
    isActorSuperAdmin: true,
    organizationSlug: "tenant-b"
  });

  expect(issueIdentityAccessToken).toHaveBeenCalledWith(
    expect.objectContaining({
      orgId: "sub-1",
      rootOrgId: "org-a",
      parentOrgId: "org-a",
      subOrganizationId: "sub-1"
    })
  );
});

test("a sub-organization of another root organization is refused", async () => {
  const foreignSubOrg = { id: "sub-foreign", name: "sub", slug: "tenant-b", rootOrgId: "org-c", parentOrgId: "org-c" };
  const { service } = makeService({ rootOrg: foreignSubOrg });

  await expect(
    service.createTokenAuthToken({
      identityId: "identity-1",
      actor,
      name: "tenant-b",
      isActorSuperAdmin: true,
      organizationSlug: "tenant-b"
    })
  ).rejects.toThrow("Organization with slug tenant-b not found");
});

test("the token stays in the home organization when the slug is absent", async () => {
  const { service, issueIdentityAccessToken } = makeService();

  await service.createTokenAuthToken({
    identityId: "identity-1",
    actor,
    name: "home",
    isActorSuperAdmin: true
  });

  expect(issueIdentityAccessToken).toHaveBeenCalledWith(
    expect.objectContaining({
      orgId: "org-a",
      rootOrgId: "org-a",
      parentOrgId: "org-a",
      subOrganizationId: null
    })
  );
});

test("the token stays in the home organization when the slug is the home slug", async () => {
  const { service, issueIdentityAccessToken } = makeService();

  await service.createTokenAuthToken({
    identityId: "identity-1",
    actor,
    name: "home",
    isActorSuperAdmin: true,
    organizationSlug: "tenant-a"
  });

  expect(issueIdentityAccessToken).toHaveBeenCalledWith(
    expect.objectContaining({
      orgId: "org-a",
      rootOrgId: "org-a",
      parentOrgId: "org-a",
      subOrganizationId: null
    })
  );
});
