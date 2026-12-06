import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { Identity } from "../models/identity";
import { IdentityAuthMethodChange } from "../models/identity-events";
import { FakeAuthMethodAdminService } from "./fake-auth-method-admin-service";
import { FakeIdentityLoginService } from "./fake-identity-login-service";
import { FakeIdentityService } from "./fake-identity-service";

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 60,
  accessTokenMaxTTL: 120,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const actor = { principal: { type: ActorType.USER, id: "user-1" }, org: { id: "org-1" } } as unknown as TActorContext;

describe("FakeIdentityLoginService.login", () => {
  test("should verify, scope to a seeded sub-org and issue, and refuse an unknown sub-org", async () => {
    // Setup
    const login = new FakeIdentityLoginService();
    const identity = Identity.create({ name: "ci", orgId: "root" });
    await login.identityStore.insert(identity);
    login
      .seedOrg({ id: "root", name: "Root", slug: "root", rootOrgId: null, parentOrgId: null })
      .seedSubOrg("root", "child", {
        id: "child",
        name: "Child",
        slug: "child",
        rootOrgId: "root",
        parentOrgId: "root"
      });
    const verify = vi.fn(async () => ({ clientSecretId: "secret-1" }));

    // Action
    const issued = await login.login({
      identityId: identity.id,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      organizationSlug: "child",
      policy,
      client: { ipAddress: "203.0.113.7" },
      verify
    });
    const refused = login.login({
      identityId: identity.id,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      organizationSlug: "missing",
      policy,
      client: { ipAddress: "203.0.113.7" },
      verify
    });

    // Assert
    expect(issued.identityAccessToken.subOrganizationId).toBe("child");
    expect(login.accessTokenService.issued[0].input).toMatchObject({
      orgId: "child",
      rootOrgId: "root",
      clientSecretId: "secret-1"
    });
    await expect(refused).rejects.toMatchObject({ details: { reasonCode: "sub_org_unauthorized" } });
  });
});

describe("FakeAuthMethodAdminService.runChange", () => {
  test("should keep the event of a committed change and roll a failed one back", async () => {
    // Setup
    const admin = new FakeAuthMethodAdminService();
    const identity = Identity.create({ name: "ci", orgId: "org-1" });
    const change = {
      identity,
      orgId: "org-1",
      authMethod: IdentityAuthMethod.AWS_AUTH,
      change: IdentityAuthMethodChange.Added,
      actor
    };

    // Action
    await admin.runChange(change, async ({ stores }) => stores.identityStore.insert(identity));
    const failed = admin.runChange(change, async ({ stores }) => {
      await stores.identityStore.deleteById(identity.id);
      throw new Error("write failed");
    });

    // Assert
    await expect(failed).rejects.toThrow("write failed");
    expect(await admin.stores.identityStore.findById(identity.id)).not.toBeNull();
    expect(admin.emitted).toHaveLength(1);
    expect(admin.emitted[0].data).toMatchObject({ resourceId: identity.id, change: "added", actorId: "user-1" });
  });
});

describe("FakeIdentityService.within", () => {
  test("should create an identity and issue its first Token Auth token, persisted under its name", async () => {
    // Setup
    const service = new FakeIdentityService();
    const tx = {} as never;

    // Action
    const identity = await service.within(tx).createIdentity({ name: "Instance Admin Identity", orgId: randomUUID() });
    const issued = await service.within(tx).attachTokenAuth({
      identity,
      policy,
      tokenName: "Instance Admin Token",
      orgId: identity.orgId,
      rootOrgId: identity.orgId,
      parentOrgId: identity.orgId
    });

    // Assert
    expect(await service.findById(identity.id)).not.toBeNull();
    expect(issued.identityAccessToken.name).toBe("Instance Admin Token");
    expect(service.accessTokenService.issued[0].persistedName).toBe("Instance Admin Token");
  });
});
