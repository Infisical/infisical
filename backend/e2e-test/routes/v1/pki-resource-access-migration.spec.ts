import {
  AccessScope,
  OrgMembershipRole,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
  ResourceMembershipRole,
  ResourceType,
  TableName
} from "@app/db/schemas";
import { down as rollbackBackfill, up as runBackfill } from "@app/db/migrations/20261215120000_pki-resource-access-backfill";
import { CaStatus, InternalCaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { EnrollmentType, IssuerType } from "@app/services/certificate-profile/certificate-profile-types";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { createActiveCertManagerProject } from "../../testUtils/cert-manager";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { overrideLicenseFeatures } from "../../testUtils/license";
import { addUserMembership, createUser, deleteUsers } from "../../testUtils/users";

describe("PKI-618 backfill migration — Existing customers E1-E6", { timeout: 60_000 }, () => {
  let restoreLicense: () => void;
  let cleanupOrg: () => Promise<void>;
  let authToken = "";
  let orgId = "";
  let projectId = "";
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    restoreLicense = overrideLicenseFeatures({ maxCas: 100, maxInternalCas: 100 });
    const isolated = await createIsolatedOrgAndProject("pki-618-migration");
    authToken = isolated.authToken;
    orgId = isolated.orgId;
    cleanupOrg = isolated.cleanup;
    projectId = await createActiveCertManagerProject(authToken);
  });

  afterAll(async () => {
    restoreLicense?.();
    await cleanupOrg?.();
    await deleteUsers(createdUserIds);
  });

  test("E1-E6: backfills direct user, machine identity, and group Product Admins as Admin; skips temp/inactive/members; idempotent; clean rollback", async () => {
    const db = testDb;

    // Create existing CA, policy, and profile
    const caRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/ca/internal",
      headers: { authorization: `Bearer ${authToken}` },
      body: {
        projectId,
        name: "mig-root-ca",
        status: CaStatus.ACTIVE,
        enableDirectIssuance: false,
        configuration: {
          type: InternalCaType.ROOT,
          commonName: "mig-root-ca.example.com",
          organization: "Test Org",
          ou: "PKI",
          country: "US",
          province: "CA",
          locality: "SF",
          keyAlgorithm: CertKeyAlgorithm.RSA_2048,
          notAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
        }
      }
    });
    expect(caRes.statusCode, caRes.payload).toBe(200);
    const caId = caRes.json<{ id: string }>().id;

    const polRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificate-policies",
      headers: { authorization: `Bearer ${authToken}` },
      body: { projectId, name: "mig-policy", subject: [{ type: "common_name", allowed: ["*"] }] }
    });
    expect(polRes.statusCode, polRes.payload).toBe(200);
    const policyId = polRes.json<{ certificatePolicy: { id: string } }>().certificatePolicy.id;

    const profRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificate-profiles",
      headers: { authorization: `Bearer ${authToken}` },
      body: {
        projectId,
        caId,
        certificatePolicyId: policyId,
        slug: "mig-profile",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        apiConfig: { autoRenew: false }
      }
    });
    expect(profRes.statusCode, profRes.payload).toBe(200);
    const profileId = profRes.json<{ certificateProfile: { id: string } }>().certificateProfile.id;

    // Seed an unrelated Application resource membership to ensure down() never touches Applications
    const [app] = await db(TableName.PkiApplication)
      .insert({ projectId, name: "mig-app" })
      .returning("id");

    // E1: Active direct Product Admin user
    const directAdmin = await createUser("e1-direct-admin");
    createdUserIds.push(directAdmin.userId);
    await addUserMembership({ userId: directAdmin.userId, orgId, role: OrgMembershipRole.Member });
    await addUserMembership({ userId: directAdmin.userId, orgId, projectId, role: ProjectMembershipRole.Admin });

    // E2: Active direct Product Admin machine identity (e.g. Terraform)
    const [identity] = await db(TableName.Identity).insert({ name: "e2-terraform-id", orgId }).returning("id");
    const [idOrgMem] = await db(TableName.Membership)
      .insert({
        scope: AccessScope.Organization,
        scopeOrgId: orgId,
        actorIdentityId: identity.id,
        isActive: true
      })
      .returning("id");
    await db(TableName.MembershipRole).insert({ membershipId: idOrgMem.id, role: OrgMembershipRole.Member, isTemporary: false });
    const [idProjMem] = await db(TableName.Membership)
      .insert({
        scope: AccessScope.Project,
        scopeOrgId: orgId,
        scopeProjectId: projectId,
        actorIdentityId: identity.id,
        isActive: true
      })
      .returning("id");
    await db(TableName.MembershipRole).insert({
      membershipId: idProjMem.id,
      role: ProjectMembershipRole.Admin,
      isTemporary: false
    });

    // E3: Active Product Admin group
    const [group] = await db(TableName.Groups)
      .insert({ orgId, name: "E3 PKI Admins", slug: `e3-pki-admins-${Date.now()}` })
      .returning("id");
    const [grpProjMem] = await db(TableName.Membership)
      .insert({
        scope: AccessScope.Project,
        scopeOrgId: orgId,
        scopeProjectId: projectId,
        actorGroupId: group.id,
        isActive: true
      })
      .returning("id");
    await db(TableName.MembershipRole).insert({
      membershipId: grpProjMem.id,
      role: ProjectMembershipRole.Admin,
      isTemporary: false
    });

    // E4a: Temporary Product Admin (must be skipped)
    const tempAdmin = await createUser("e4-temp-admin");
    createdUserIds.push(tempAdmin.userId);
    await addUserMembership({ userId: tempAdmin.userId, orgId, role: OrgMembershipRole.Member });
    const [tempProjMem] = await db(TableName.Membership)
      .insert({
        scope: AccessScope.Project,
        scopeOrgId: orgId,
        scopeProjectId: projectId,
        actorUserId: tempAdmin.userId,
        isActive: true
      })
      .returning("id");
    await db(TableName.MembershipRole).insert({
      membershipId: tempProjMem.id,
      role: ProjectMembershipRole.Admin,
      isTemporary: true,
      temporaryMode: "relative",
      temporaryRange: "1h",
      temporaryAccessStartTime: new Date(),
      temporaryAccessEndTime: new Date(Date.now() + 3600_000)
    });

    // E4b: Inactive Product Admin (must be skipped)
    const inactiveAdmin = await createUser("e4-inactive-admin");
    createdUserIds.push(inactiveAdmin.userId);
    await addUserMembership({ userId: inactiveAdmin.userId, orgId, role: OrgMembershipRole.Member });
    const [inactiveProjMem] = await db(TableName.Membership)
      .insert({
        scope: AccessScope.Project,
        scopeOrgId: orgId,
        scopeProjectId: projectId,
        actorUserId: inactiveAdmin.userId,
        isActive: false
      })
      .returning("id");
    await db(TableName.MembershipRole).insert({
      membershipId: inactiveProjMem.id,
      role: ProjectMembershipRole.Admin,
      isTemporary: false
    });

    // E4c: Org-deactivated Product Admin whose project membership row is still isActive = true (must be skipped)
    const orgDeactivatedAdmin = await createUser("e4c-org-deactivated-admin");
    createdUserIds.push(orgDeactivatedAdmin.userId);
    const [deactivatedOrgMem] = await db(TableName.Membership)
      .insert({
        scope: AccessScope.Organization,
        scopeOrgId: orgId,
        actorUserId: orgDeactivatedAdmin.userId,
        isActive: false
      })
      .returning("id");
    await db(TableName.MembershipRole).insert({
      membershipId: deactivatedOrgMem.id,
      role: OrgMembershipRole.Member,
      isTemporary: false
    });
    await addUserMembership({
      userId: orgDeactivatedAdmin.userId,
      orgId,
      projectId,
      role: ProjectMembershipRole.Admin
    });

    // E5: Regular Product Member (must be skipped)
    const member = await createUser("e5-member");
    createdUserIds.push(member.userId);
    await addUserMembership({ userId: member.userId, orgId, role: OrgMembershipRole.Member });
    await addUserMembership({ userId: member.userId, orgId, projectId, role: ProjectMembershipRole.Member });

    // Seed an Application membership row to verify rollback doesn't touch Applications
    const [appMem] = await db(TableName.Membership)
      .insert({
        scope: RESOURCE_SCOPE,
        scopeOrgId: orgId,
        scopeProjectId: projectId,
        scopeResourceType: ResourceType.CertificateApplication,
        scopeResourceId: app.id,
        actorUserId: directAdmin.userId,
        isActive: true
      })
      .returning("id");
    await db(TableName.MembershipRole).insert({
      membershipId: appMem.id,
      role: ResourceMembershipRole.Admin,
      isTemporary: false
    });

    // Simulate pre-migration DB state: clear all CA/Policy/Profile resource grants for this project
    const preRows = await db(TableName.Membership)
      .where({ scope: RESOURCE_SCOPE, scopeProjectId: projectId })
      .whereIn("scopeResourceType", [
        ResourceType.CertificateAuthority,
        ResourceType.CertificatePolicy,
        ResourceType.CertificateProfile
      ])
      .select("id");
    if (preRows.length) {
      const preIds = preRows.map((r: { id: string }) => r.id);
      await db(TableName.MembershipRole).whereIn("membershipId", preIds).delete();
      await db(TableName.Membership).whereIn("id", preIds).delete();
    }

    // Run backfill migration!
    await runBackfill(db);

    const fetchGrants = async (resourceType: ResourceType, resourceId: string) =>
      db(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .where({
          scope: RESOURCE_SCOPE,
          scopeProjectId: projectId,
          scopeResourceType: resourceType,
          scopeResourceId: resourceId
        })
        .select(
          `${TableName.Membership}.actorUserId`,
          `${TableName.Membership}.actorIdentityId`,
          `${TableName.Membership}.actorGroupId`,
          `${TableName.MembershipRole}.role`,
          `${TableName.MembershipRole}.isTemporary`
        );

    for (const [type, id] of [
      [ResourceType.CertificateAuthority, caId],
      [ResourceType.CertificatePolicy, policyId],
      [ResourceType.CertificateProfile, profileId]
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const grants = await fetchGrants(type, id);

      // E1: Direct admin user backfilled as permanent Admin
      expect(grants).toContainEqual(
        expect.objectContaining({ actorUserId: directAdmin.userId, role: ResourceMembershipRole.Admin, isTemporary: false })
      );
      // E2: Machine identity admin backfilled as permanent Admin
      expect(grants).toContainEqual(
        expect.objectContaining({ actorIdentityId: identity.id, role: ResourceMembershipRole.Admin, isTemporary: false })
      );
      // E3: Group admin backfilled as permanent Admin
      expect(grants).toContainEqual(
        expect.objectContaining({ actorGroupId: group.id, role: ResourceMembershipRole.Admin, isTemporary: false })
      );
      // E4: Temporary, project-inactive, and org-deactivated admins NOT backfilled
      expect(grants.some((g) => g.actorUserId === tempAdmin.userId)).toBe(false);
      expect(grants.some((g) => g.actorUserId === inactiveAdmin.userId)).toBe(false);
      expect(grants.some((g) => g.actorUserId === orgDeactivatedAdmin.userId)).toBe(false);
      // E5: Non-admin member NOT backfilled
      expect(grants.some((g) => g.actorUserId === member.userId)).toBe(false);
    }

    // E6a: Idempotency — running up() again creates zero duplicate rows
    const countBefore = (await fetchGrants(ResourceType.CertificateAuthority, caId)).length;
    await runBackfill(db);
    const countAfter = (await fetchGrants(ResourceType.CertificateAuthority, caId)).length;
    expect(countAfter).toBe(countBefore);

    // E6b: Rollback — down() removes CA/Policy/Profile grants while preserving Application grants
    await rollbackBackfill(db);
    expect(await fetchGrants(ResourceType.CertificateAuthority, caId)).toHaveLength(0);
    expect(await fetchGrants(ResourceType.CertificatePolicy, policyId)).toHaveLength(0);
    expect(await fetchGrants(ResourceType.CertificateProfile, profileId)).toHaveLength(0);

    const remainingAppGrant = await db(TableName.Membership).where({ id: appMem.id }).first();
    expect(remainingAppGrant).toBeDefined();

    // Re-run up() to leave DB clean
    await runBackfill(db);
  });
});
