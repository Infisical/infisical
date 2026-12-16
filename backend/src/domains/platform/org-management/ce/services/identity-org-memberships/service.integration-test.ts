import {
  AccessScope,
  IdentityAuthMethod,
  OrgMembershipRole,
  OrgMembershipStatus,
  ProjectMembershipRole,
  TableName
} from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { setupIntegration, setupRedis } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import {
  AccessTokenPolicy,
  MachineIdentitiesModule,
  TMachineIdentitiesDeps
} from "@app/domains/platform/machine-identities/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { crypto } from "@app/lib/crypto";

import { TOrgManagementStores } from "../dependencies";
import { IdentityOrgMembershipService } from "./service";

const AUTH_SECRET = "identity-org-membership-secret";
const NOT_A_MEMBER = "Failed to authorize: Identity is not a member of the organization";
const member = [{ role: OrgMembershipRole.Member, isTemporary: false }];

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// Deactivating an identity's org membership must refuse the tokens it already holds, whatever reaches the identity's
// projects, and reactivating must let them through again. The refusal is the access token check every identity
// request runs, so this drives the real membership write and the real token check on Postgres and Redis.
describe("IdentityOrgMembershipService.updateMembership on Postgres and Redis", () => {
  const h = setupIntegration();
  const redis = setupRedis();

  beforeAll(async () => {
    await crypto.initialize(async () => null);
  });

  const arrange = async () => {
    const org = await h.factories.organization();
    const admin = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: admin.id, role: OrgMembershipRole.Admin });
    const [identity] = await h.db(TableName.Identity).insert({ name: "deploy-bot", orgId: org.id }).returning("*");
    const [membership] = await h
      .db(TableName.Membership)
      .insert({
        scope: AccessScope.Organization,
        scopeOrgId: org.id,
        actorIdentityId: identity.id,
        status: OrgMembershipStatus.Accepted,
        isActive: true
      })
      .returning("*");
    await h.db(TableName.MembershipRole).insert({ membershipId: membership.id, role: OrgMembershipRole.Member });

    const accessControl = accessControlServices(h.db);
    const organizations = buildOrganizationsModule(h.db);
    const machineIdentities = new MachineIdentitiesModule({
      db: h.db,
      keyStore: await redis.newKeyStore(),
      membershipService: accessControl.membershipService,
      actorContextService: organizations.actorContextService,
      config: {
        authSecret: AUTH_SECRET,
        maxMachineIdentityTokenAgeSeconds: 7_776_000,
        legacyAccessTokenExpirationEnforcedAt: new Date("2026-05-04T00:00:00.000Z")
      }
    } as unknown as TMachineIdentitiesDeps);
    const { accessTokenService } = machineIdentities;
    const service = new IdentityOrgMembershipService(
      organizations.orgPermissionService,
      organizations.orgIdentityMembershipService,
      machineIdentities.identityService,
      accessTokenService,
      new TransactionRunner<TOrgManagementStores>(h.db, (_trx, locks) => ({ locks })),
      { pageOrgMemberships: () => Promise.reject(new Error("not used")) }
    );

    const { accessToken } = await accessTokenService.issue({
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
        accessTokenNumUsesLimit: 0,
        accessTokenPeriod: 0,
        accessTokenTrustedIps: []
      })
    });
    const token = crypto.jwt().verify(accessToken, AUTH_SECRET) as Parameters<
      typeof accessTokenService.validate
    >[0]["token"];
    const actor = actorContext({ principal: userPrincipal({ id: admin.id }), org: actorOrg({ id: org.id }) });
    const setActive = (isActive: boolean) =>
      service.updateMembership({ actor, identityId: identity.id, roles: member, isActive });
    const validate = () => accessTokenService.validate({ token, ipAddress: "10.1.2.3" });

    return { org, identity, accessControl, setActive, validate };
  };

  test("should refuse the identity's token once its org membership is deactivated", async () => {
    // Setup
    const { identity, setActive, validate } = await arrange();
    await expect(validate()).resolves.toMatchObject({ identityId: identity.id });

    // Action
    await setActive(false);

    // Assert
    await expect(validate()).rejects.toThrow(NOT_A_MEMBER);
  });

  test("should accept the same token again once the org membership is reactivated", async () => {
    // Setup
    const { identity, setActive, validate } = await arrange();
    await setActive(false);
    await expect(validate()).rejects.toThrow(NOT_A_MEMBER);

    // Action
    await setActive(true);

    // Assert
    await expect(validate()).resolves.toMatchObject({ identityId: identity.id });
  });

  test("should refuse the token of a deactivated identity whose only project access comes from a group", async () => {
    // Setup
    const { org, identity, accessControl, setActive, validate } = await arrange();
    const { project } = await h.factories.project({ orgId: org.id, environments: [] });
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: org.id, name: "deployers", slug: `deployers-${identity.id}` })
      .returning("*");
    await h.db(TableName.IdentityGroupMembership).insert({ identityId: identity.id, groupId: group.id });
    const [groupMembership] = await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Project, scopeOrgId: org.id, scopeProjectId: project.id, actorGroupId: group.id })
      .returning("*");
    await h
      .db(TableName.MembershipRole)
      .insert({ membershipId: groupMembership.id, role: ProjectMembershipRole.Admin });
    const projectGrants = await accessControl.actorGrantsService.getActorGrants({
      actor: Actor.identity(identity.id),
      scope: { scope: AccessScope.Project, orgId: org.id, projectId: project.id }
    });
    expect(projectGrants.hasMembership).toBe(true);
    await expect(validate()).resolves.toMatchObject({ identityId: identity.id });

    // Action
    await setActive(false);

    // Assert
    await expect(validate()).rejects.toThrow(NOT_A_MEMBER);
  });
});
