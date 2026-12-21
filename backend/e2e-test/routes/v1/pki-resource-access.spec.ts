import type { Knex } from "knex";

import {
  AccessScope,
  OrgMembershipRole,
  ProjectMembershipRole,
  ResourceMembershipRole,
  TableName
} from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { CaStatus, InternalCaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { EnrollmentType, IssuerType } from "@app/services/certificate-profile/certificate-profile-types";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";
import { PkiResourceMemberKind } from "@app/services/pki-resource-access/pki-resource-access-types";

import { createActiveCertManagerProject } from "../../testUtils/cert-manager";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { overrideLicenseFeatures } from "../../testUtils/license";
import {
  addUserMembership,
  createProjectMemberUser,
  createUser,
  createUserAccessToken,
  deleteUsers
} from "../../testUtils/users";

declare const testDb: Knex;

describe("PKI per-resource access (PKI-618)", { timeout: 60_000 }, () => {
  let restoreLicense: () => void;
  let cleanupOrg: () => Promise<void>;
  let creatorToken = "";
  let orgId = "";
  let projectId = "";
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    restoreLicense = overrideLicenseFeatures({ maxCas: 100, maxInternalCas: 100 });
    const isolated = await createIsolatedOrgAndProject("pki-resource-access");
    creatorToken = isolated.authToken;
    orgId = isolated.orgId;
    cleanupOrg = isolated.cleanup;
    projectId = await createActiveCertManagerProject(creatorToken);
  });

  afterAll(async () => {
    restoreLicense?.();
    await cleanupOrg?.();
    await deleteUsers(createdUserIds);
  });

  const createInternalCa = async (name: string, type: InternalCaType, token: string) => {
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/ca/internal",
      headers: { authorization: `Bearer ${token}` },
      body: {
        projectId,
        name,
        status: CaStatus.ACTIVE,
        enableDirectIssuance: false,
        configuration: {
          type,
          commonName: `${name}.example.com`,
          organization: "Test Org",
          ou: "PKI",
          country: "US",
          province: "CA",
          locality: "SF",
          keyAlgorithm: CertKeyAlgorithm.RSA_2048,
          ...(type === InternalCaType.ROOT
            ? { notAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString() }
            : {})
        }
      }
    });
    expect(res.statusCode, res.payload).toBe(200);
    return res.json<{ id: string; name: string }>();
  };

  const createProjectAdminUser = async (label: string) => {
    const { userId, username } = await createUser(label);
    createdUserIds.push(userId);
    await addUserMembership({ userId, orgId, role: OrgMembershipRole.Member });
    await addUserMembership({ userId, orgId, projectId, role: ProjectMembershipRole.Admin });
    const token = await createUserAccessToken({ userId, orgId });
    return { userId, username, token };
  };

  const createPolicy = async (name: string, token: string) => {
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificate-policies",
      headers: { authorization: `Bearer ${token}` },
      body: {
        projectId,
        name,
        subject: [{ type: "common_name", allowed: ["*"] }]
      }
    });
    expect(res.statusCode).toBe(200);
    return (JSON.parse(res.payload) as { certificatePolicy: { id: string; name: string } }).certificatePolicy;
  };

  test("enforces creator Admin, member implicit Read, Operator vs Admin roles, last-Admin lock, and unowned Product Admin self-grant", async () => {
    const member = await createProjectMemberUser({
      label: "member",
      orgId,
      projectId,
      createdUserIds
    });
    const otherAdmin = await createProjectAdminUser("other-admin");

    const ca = await createInternalCa("pki618-root-ca", InternalCaType.ROOT, creatorToken);

    // 1. Creator starts as sole Admin.
    const creatorAccessRes = await testServer.inject({
      method: "GET",
      url: `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}?projectId=${projectId}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(creatorAccessRes.statusCode).toBe(200);
    const creatorAccess = JSON.parse(creatorAccessRes.payload) as {
      adminCount: number;
      callerCapabilities: {
        canRead: boolean;
        canEdit: boolean;
        canDelete: boolean;
        canManageAccess: boolean;
        isProjectAdmin: boolean;
      };
      grants: { id: string; role: string }[];
    };
    expect(creatorAccess.adminCount).toBe(1);
    expect(creatorAccess.callerCapabilities).toEqual({
      canRead: true,
      canEdit: true,
      canDelete: true,
      canManageAccess: true,
      isProjectAdmin: true
    });

    // 2. Member has implicit Read, cannot edit, cannot manage access.
    const memberRead = await testServer.inject({
      method: "GET",
      url: `/api/v1/cert-manager/ca/internal/${ca.id}?projectId=${projectId}`,
      headers: { authorization: `Bearer ${member.token}` }
    });
    expect(memberRead.statusCode).toBe(200);

    const memberEditDenied = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/cert-manager/ca/internal/${ca.id}`,
      headers: { authorization: `Bearer ${member.token}` },
      body: { projectId, status: "disabled" }
    });
    expect(memberEditDenied.statusCode).toBe(403);
    expect(memberEditDenied.json<{ message: string }>().message).toMatch(
      /^You need Operator or Admin access on (this certificate authority|certificate authority 'pki618-root-ca') to change it\. An Admin of this certificate authority can grant it under Manage Access, and a Product Admin can use Get admin access to become one\.$/
    );

    // 3. Unowned Product Admin cannot edit until adding themselves via Manage Access.
    const adminEditDenied = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/cert-manager/ca/internal/${ca.id}`,
      headers: { authorization: `Bearer ${otherAdmin.token}` },
      body: { projectId, status: "disabled" }
    });
    expect(adminEditDenied.statusCode).toBe(403);

    // 4. Unowned Product Admin can grant Operator to member.
    const grantOperatorRes = await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}`,
      headers: { authorization: `Bearer ${otherAdmin.token}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId,
        role: ResourceMembershipRole.Operator
      }
    });
    expect(grantOperatorRes.statusCode).toBe(201);
    const operatorGrantId = (JSON.parse(grantOperatorRes.payload) as { grant: { id: string } }).grant.id;

    // 5. Operator can update CA status, but cannot toggle delete protection or delete CA.
    const memberEditOk = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/cert-manager/ca/internal/${ca.id}`,
      headers: { authorization: `Bearer ${member.token}` },
      body: { projectId, status: "disabled" }
    });
    expect(memberEditOk.statusCode).toBe(200);

    const memberDeleteProtDenied = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/cert-manager/ca/internal/${ca.id}`,
      headers: { authorization: `Bearer ${member.token}` },
      body: { projectId, hasDeleteProtection: true }
    });
    expect(memberDeleteProtDenied.statusCode).toBe(403);

    const memberDeleteDenied = await testServer.inject({
      method: "DELETE",
      url: `/api/v1/cert-manager/ca/internal/${ca.id}?projectId=${projectId}`,
      headers: { authorization: `Bearer ${member.token}` }
    });
    expect(memberDeleteDenied.statusCode).toBe(403);

    // 6. Cannot remove the sole Admin.
    const soleAdminId = creatorAccess.grants[0].id;
    const removeSoleDenied = await testServer.inject({
      method: "DELETE",
      url: `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}/${soleAdminId}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(removeSoleDenied.statusCode).toBe(400);
    expect(removeSoleDenied.payload).toContain("At least one Admin must remain");

    // 7. POST on existing direct member refuses and directs caller to PATCH.
    const duplicateGrantRes = await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}`,
      headers: { authorization: `Bearer ${otherAdmin.token}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId,
        role: ResourceMembershipRole.Admin
      }
    });
    expect(duplicateGrantRes.statusCode).toBe(400);
    expect(duplicateGrantRes.payload).toContain("Use PATCH to update their role");

    // 8. Concurrent duplicate POST grants produce one 201 and one 400 (never 500).
    const concurrentMember = await createProjectMemberUser({
      label: "concurrent-member",
      orgId,
      projectId,
      createdUserIds
    });
    const [raceA, raceB] = await Promise.all([
      testServer.inject({
        method: "POST",
        url: `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}`,
        headers: { authorization: `Bearer ${creatorToken}` },
        body: {
          actorType: PkiResourceMemberKind.User,
          actorId: concurrentMember.userId,
          role: ResourceMembershipRole.Operator
        }
      }),
      testServer.inject({
        method: "POST",
        url: `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}`,
        headers: { authorization: `Bearer ${creatorToken}` },
        body: {
          actorType: PkiResourceMemberKind.User,
          actorId: concurrentMember.userId,
          role: ResourceMembershipRole.Operator
        }
      })
    ]);
    const raceStatuses = [raceA.statusCode, raceB.statusCode].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([201, 400]);

    // 9. Removing Operator returns member to default Read.
    const removeMember = await testServer.inject({
      method: "DELETE",
      url: `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}/${operatorGrantId}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(removeMember.statusCode).toBe(204);
  });

  test("enforces cross-entity rules on profile create/edit and generate-intermediate with actionable errors", async () => {
    const member = await createProjectMemberUser({
      label: "cross-member",
      orgId,
      projectId,
      createdUserIds
    });

    const parentCa = await createInternalCa("pki618-parent-ca", InternalCaType.ROOT, creatorToken);
    const otherCa = await createInternalCa("pki618-other-ca", InternalCaType.ROOT, creatorToken);
    const interCa = await createInternalCa("pki618-inter-ca", InternalCaType.INTERMEDIATE, creatorToken);
    const policyA = await createPolicy("pki618-policy-a", creatorToken);
    const policyB = await createPolicy("pki618-policy-b", creatorToken);

    const createProfileRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificate-profiles",
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        projectId,
        caId: parentCa.id,
        certificatePolicyId: policyA.id,
        slug: "pki618-cross-profile",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        apiConfig: { autoRenew: false }
      }
    });
    expect(createProfileRes.statusCode).toBe(200);
    const profileId = (JSON.parse(createProfileRes.payload) as { certificateProfile: { id: string } })
      .certificateProfile.id;

    // Grant member Operator on the profile ONLY.
    await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/resource-access/certificate-profile/${profileId}`,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId,
        role: ResourceMembershipRole.Operator
      }
    });

    // Editing profile description without changing CA or policy succeeds.
    const editUnchangedRes = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/cert-manager/certificate-profiles/${profileId}`,
      headers: { authorization: `Bearer ${member.token}` },
      body: { description: "Updated without touching CA or policy" }
    });
    expect(editUnchangedRes.statusCode).toBe(200);

    // Creating a profile as an unowned Product Admin targeting otherCa fails naming otherCa.
    const otherAdmin = await createProjectAdminUser("cross-admin");
    const createProfileCaDenied = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificate-profiles",
      headers: { authorization: `Bearer ${otherAdmin.token}` },
      body: {
        projectId,
        caId: otherCa.id,
        certificatePolicyId: policyB.id,
        slug: "pki618-denied-ca-profile",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        apiConfig: { autoRenew: false }
      }
    });
    expect(createProfileCaDenied.statusCode, createProfileCaDenied.payload).toBe(403);
    expect(createProfileCaDenied.payload).toContain(otherCa.name);

    // Grant otherAdmin Operator on otherCa ONLY; creating profile with policyB fails naming policyB.
    await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/resource-access/certificate-authority/${otherCa.id}`,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: otherAdmin.userId,
        role: ResourceMembershipRole.Operator
      }
    });
    const createProfilePolicyDenied = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificate-profiles",
      headers: { authorization: `Bearer ${otherAdmin.token}` },
      body: {
        projectId,
        caId: otherCa.id,
        certificatePolicyId: policyB.id,
        slug: "pki618-denied-policy-profile",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        apiConfig: { autoRenew: false }
      }
    });
    expect(createProfilePolicyDenied.statusCode, createProfilePolicyDenied.payload).toBe(403);
    expect(createProfilePolicyDenied.payload).toContain(policyB.name);

    // Grant member Operator on interCa ONLY, then try generate-intermediate with parentCa: must name parentCa.
    await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/resource-access/certificate-authority/${interCa.id}`,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId,
        role: ResourceMembershipRole.Operator
      }
    });

    const genInterDenied = await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/ca/internal/${interCa.id}/certificate`,
      headers: { authorization: `Bearer ${member.token}` },
      body: {
        parentCaId: parentCa.id,
        notBefore: new Date().toISOString(),
        notAfter: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString(),
        maxPathLength: 0
      }
    });
    expect(genInterDenied.statusCode, genInterDenied.payload).toBe(403);
    expect(genInterDenied.payload).toContain(parentCa.name);

    // Filtered list endpoints (?editableOnly=true) return only CAs/policies member has Admin or Operator on.
    const editableCasRes = await testServer.inject({
      method: "GET",
      url: `/api/v1/cert-manager/ca?projectId=${projectId}&editableOnly=true`,
      headers: { authorization: `Bearer ${member.token}` }
    });
    expect(editableCasRes.statusCode).toBe(200);
    const editableCaIds = (
      JSON.parse(editableCasRes.payload) as { certificateAuthorities: { id: string }[] }
    ).certificateAuthorities.map((c) => c.id);
    expect(editableCaIds).toContain(interCa.id);
    expect(editableCaIds).not.toContain(parentCa.id);

    const editablePoliciesRes = await testServer.inject({
      method: "GET",
      url: `/api/v1/cert-manager/certificate-policies?projectId=${projectId}&editableOnly=true`,
      headers: { authorization: `Bearer ${member.token}` }
    });
    expect(editablePoliciesRes.statusCode).toBe(200);
    const editablePolicies = (
      JSON.parse(editablePoliciesRes.payload) as { certificatePolicies: { id: string }[] }
    ).certificatePolicies;
    expect(editablePolicies).toHaveLength(0);
  });

  test("lets a Product Admin with Operator on a policy and no CA role create a self-signed profile, and names the item they lack a role on otherwise", async () => {
    const ca = await createInternalCa("pki618-ss-ca", InternalCaType.ROOT, creatorToken);
    const policy = await createPolicy("pki618-ss-policy", creatorToken);
    const unownedPolicy = await createPolicy("pki618-ss-unowned-policy", creatorToken);
    const admin = await createProjectAdminUser("ss-admin");

    const grantRes = await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/resource-access/certificate-policy/${policy.id}`,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: { actorType: PkiResourceMemberKind.User, actorId: admin.userId, role: ResourceMembershipRole.Operator }
    });
    expect(grantRes.statusCode, grantRes.payload).toBe(201);

    const editableCasRes = await testServer.inject({
      method: "GET",
      url: `/api/v1/cert-manager/ca?projectId=${projectId}&editableOnly=true`,
      headers: { authorization: `Bearer ${admin.token}` }
    });
    expect(editableCasRes.statusCode, editableCasRes.payload).toBe(200);
    expect(editableCasRes.json<{ certificateAuthorities: unknown[] }>().certificateAuthorities).toHaveLength(0);

    const createProfile = (slug: string, body: Record<string, unknown>) =>
      testServer.inject({
        method: "POST",
        url: "/api/v1/cert-manager/certificate-profiles",
        headers: { authorization: `Bearer ${admin.token}` },
        body: { projectId, slug, enrollmentType: EnrollmentType.API, apiConfig: { autoRenew: false }, ...body }
      });

    const selfSigned = await createProfile("pki618-ss-profile", {
      certificatePolicyId: policy.id,
      issuerType: IssuerType.SELF_SIGNED
    });
    expect(selfSigned.statusCode, selfSigned.payload).toBe(200);
    const created = selfSigned.json<{ certificateProfile: { caId: string | null; certificatePolicyId: string } }>()
      .certificateProfile;
    expect(created.caId).toBeNull();
    expect(created.certificatePolicyId).toBe(policy.id);

    const caBacked = await createProfile("pki618-ss-ca-profile", {
      caId: ca.id,
      certificatePolicyId: policy.id,
      issuerType: IssuerType.CA
    });
    expect(caBacked.statusCode, caBacked.payload).toBe(403);
    expect(caBacked.json<{ message: string }>().message).toContain(`certificate authority '${ca.name}'`);

    const selfSignedUnownedPolicy = await createProfile("pki618-ss-unowned-profile", {
      certificatePolicyId: unownedPolicy.id,
      issuerType: IssuerType.SELF_SIGNED
    });
    expect(selfSignedUnownedPolicy.statusCode, selfSignedUnownedPolicy.payload).toBe(403);
    expect(selfSignedUnownedPolicy.json<{ message: string }>().message).toContain(
      `certificate policy '${unownedPolicy.name}'`
    );
  });

  test("lets a Product Member with no item role list and read a CA, a policy and a profile but not change or delete them", async () => {
    const member = await createProjectMemberUser({ label: "read-only-member", orgId, projectId, createdUserIds });
    const ca = await createInternalCa("pki618-ro-ca", InternalCaType.ROOT, creatorToken);
    const policy = await createPolicy("pki618-ro-policy", creatorToken);
    const profileRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificate-profiles",
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        projectId,
        caId: ca.id,
        certificatePolicyId: policy.id,
        slug: "pki618-ro-profile",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        apiConfig: { autoRenew: false }
      }
    });
    expect(profileRes.statusCode, profileRes.payload).toBe(200);
    const profileId = profileRes.json<{ certificateProfile: { id: string } }>().certificateProfile.id;

    const asMember = (method: "GET" | "PATCH" | "DELETE", url: string, body?: Record<string, unknown>) =>
      testServer.inject({ method, url, headers: { authorization: `Bearer ${member.token}` }, body });

    const items = [
      {
        label: "certificate authority",
        id: ca.id,
        list: `/api/v1/cert-manager/ca?projectId=${projectId}`,
        listKey: "certificateAuthorities",
        get: `/api/v1/cert-manager/ca/internal/${ca.id}?projectId=${projectId}`,
        edit: { url: `/api/v1/cert-manager/ca/internal/${ca.id}`, body: { projectId, status: "disabled" } },
        del: `/api/v1/cert-manager/ca/internal/${ca.id}?projectId=${projectId}`
      },
      {
        label: "certificate policy",
        id: policy.id,
        list: `/api/v1/cert-manager/certificate-policies?projectId=${projectId}`,
        listKey: "certificatePolicies",
        get: `/api/v1/cert-manager/certificate-policies/${policy.id}?projectId=${projectId}`,
        edit: { url: `/api/v1/cert-manager/certificate-policies/${policy.id}`, body: { description: "member edit" } },
        del: `/api/v1/cert-manager/certificate-policies/${policy.id}`
      },
      {
        label: "certificate profile",
        id: profileId,
        list: `/api/v1/cert-manager/certificate-profiles?projectId=${projectId}`,
        listKey: "certificateProfiles",
        get: `/api/v1/cert-manager/certificate-profiles/${profileId}?projectId=${projectId}`,
        edit: { url: `/api/v1/cert-manager/certificate-profiles/${profileId}`, body: { description: "member edit" } },
        del: `/api/v1/cert-manager/certificate-profiles/${profileId}`
      }
    ];

    for (const item of items) {
      // eslint-disable-next-line no-await-in-loop
      const listRes = await asMember("GET", item.list);
      expect(listRes.statusCode, `${item.label} list: ${listRes.payload}`).toBe(200);
      expect(
        listRes.json<Record<string, { id: string }[]>>()[item.listKey].map((row) => row.id),
        `${item.label} list`
      ).toContain(item.id);

      // eslint-disable-next-line no-await-in-loop
      const getRes = await asMember("GET", item.get);
      expect(getRes.statusCode, `${item.label} get: ${getRes.payload}`).toBe(200);

      // eslint-disable-next-line no-await-in-loop
      const editRes = await asMember("PATCH", item.edit.url, item.edit.body);
      expect(editRes.statusCode, `${item.label} edit: ${editRes.payload}`).toBe(403);

      // eslint-disable-next-line no-await-in-loop
      const deleteRes = await asMember("DELETE", item.del);
      expect(deleteRes.statusCode, `${item.label} delete: ${deleteRes.payload}`).toBe(403);

      // eslint-disable-next-line no-await-in-loop
      const afterRes = await testServer.inject({
        method: "GET",
        url: item.get,
        headers: { authorization: `Bearer ${creatorToken}` }
      });
      expect(afterRes.statusCode, `${item.label} still exists: ${afterRes.payload}`).toBe(200);
      expect(afterRes.payload, `${item.label} unchanged`).not.toContain("member edit");
      expect(afterRes.payload, `${item.label} unchanged`).not.toContain('"status":"disabled"');
    }
  });

  const resourceMembershipRows = (resourceId: string) =>
    testDb(TableName.Membership).whereRaw(`lower("scopeResourceId") = ?`, [resourceId.toLowerCase()]);

  test("treats an upper-case resource ID and actor ID on every access route like lower case", async () => {
    const member = await createProjectMemberUser({ label: "upper-member", orgId, projectId, createdUserIds });
    const ca = await createInternalCa("pki618-upper-ca", InternalCaType.ROOT, creatorToken);
    const upperCaUrl = `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id.toUpperCase()}`;

    const grantRes = await testServer.inject({
      method: "POST",
      url: upperCaUrl,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId.toUpperCase(),
        role: ResourceMembershipRole.Operator
      }
    });
    expect(grantRes.statusCode, grantRes.payload).toBe(201);
    const grant = grantRes.json<{ grant: { id: string; actorId: string } }>().grant;
    expect(grant.actorId).toBe(member.userId);

    const [upperList, lowerList] = await Promise.all(
      [upperCaUrl, `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}`].map((url) =>
        testServer.inject({ method: "GET", url, headers: { authorization: `Bearer ${creatorToken}` } })
      )
    );
    expect(upperList.statusCode).toBe(200);
    expect(upperList.json()).toEqual(lowerList.json());
    expect(upperList.json<{ grants: { id: string }[] }>().grants.map((g) => g.id)).toContain(grant.id);

    const updateRes = await testServer.inject({
      method: "PATCH",
      url: `${upperCaUrl}/${grant.id}`,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: { role: ResourceMembershipRole.Admin }
    });
    expect(updateRes.statusCode, updateRes.payload).toBe(200);
    expect(updateRes.json<{ grant: { role: string } }>().grant.role).toBe(ResourceMembershipRole.Admin);

    const revokeRes = await testServer.inject({
      method: "DELETE",
      url: `${upperCaUrl}/${grant.id}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(revokeRes.statusCode, revokeRes.payload).toBe(204);
    expect(await testDb(TableName.Membership).where({ id: grant.id })).toHaveLength(0);
  });

  test("deleting a policy or a profile by upper-case ID removes its access grants", async () => {
    const ca = await createInternalCa("pki618-delete-ca", InternalCaType.ROOT, creatorToken);
    const policy = await createPolicy("pki618-delete-policy", creatorToken);
    const profilePolicy = await createPolicy("pki618-delete-profile-policy", creatorToken);
    const profileRes = await testServer.inject({
      method: "POST",
      url: "/api/v1/cert-manager/certificate-profiles",
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        projectId,
        caId: ca.id,
        certificatePolicyId: profilePolicy.id,
        slug: "pki618-delete-profile",
        enrollmentType: EnrollmentType.API,
        issuerType: IssuerType.CA,
        apiConfig: { autoRenew: false }
      }
    });
    expect(profileRes.statusCode, profileRes.payload).toBe(200);
    const profileId = profileRes.json<{ certificateProfile: { id: string } }>().certificateProfile.id;

    for (const [path, id] of [
      ["certificate-policies", policy.id],
      ["certificate-profiles", profileId]
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect(await resourceMembershipRows(id)).not.toHaveLength(0);
      // eslint-disable-next-line no-await-in-loop
      const deleteRes = await testServer.inject({
        method: "DELETE",
        url: `/api/v1/cert-manager/${path}/${id.toUpperCase()}`,
        headers: { authorization: `Bearer ${creatorToken}` }
      });
      expect(deleteRes.statusCode, deleteRes.payload).toBe(200);
      // eslint-disable-next-line no-await-in-loop
      expect(await resourceMembershipRows(id)).toHaveLength(0);
    }
  });

  test("marks which Admins count toward the last-Admin rule and lets an Admin who can't act be removed", async () => {
    const ca = await createInternalCa("pki618-counts-ca", InternalCaType.ROOT, creatorToken);
    const caUrl = `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id}`;
    const lapsed = await createProjectMemberUser({ label: "lapsed-admin", orgId, projectId, createdUserIds });

    const grantRes = await testServer.inject({
      method: "POST",
      url: caUrl,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: { actorType: PkiResourceMemberKind.User, actorId: lapsed.userId, role: ResourceMembershipRole.Admin }
    });
    expect(grantRes.statusCode, grantRes.payload).toBe(201);
    const lapsedGrantId = grantRes.json<{ grant: { id: string } }>().grant.id;

    const lapsedProductRow = (await testDb(TableName.Membership)
      .where({ scope: AccessScope.Project, scopeProjectId: projectId, actorUserId: lapsed.userId })
      .first("id")) as { id: string };
    await testDb(TableName.MembershipRole)
      .where({ membershipId: lapsedProductRow.id })
      .update({
        isTemporary: true,
        temporaryMode: "relative",
        temporaryRange: "1h",
        temporaryAccessStartTime: new Date(Date.now() - 2 * 60 * 60 * 1000),
        temporaryAccessEndTime: new Date(Date.now() - 60 * 60 * 1000)
      });

    const rosterRes = await testServer.inject({
      method: "GET",
      url: caUrl,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(rosterRes.statusCode, rosterRes.payload).toBe(200);
    const roster = rosterRes.json<{ adminCount: number; grants: { id: string; countsAsAdmin: boolean }[] }>();
    const creatorGrant = roster.grants.find((g) => g.id !== lapsedGrantId);
    expect(roster.adminCount).toBe(1);
    expect(roster.grants.map((g) => [g.id, g.countsAsAdmin]).sort()).toEqual(
      [
        [creatorGrant?.id, true],
        [lapsedGrantId, false]
      ].sort()
    );

    const revokeCreator = await testServer.inject({
      method: "DELETE",
      url: `${caUrl}/${creatorGrant?.id}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(revokeCreator.statusCode, revokeCreator.payload).toBe(400);
    expect(revokeCreator.json<{ message: string }>().message).toBe(
      "At least one Admin must remain on this certificate authority."
    );

    const revokeLapsed = await testServer.inject({
      method: "DELETE",
      url: `${caUrl}/${lapsedGrantId}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(revokeLapsed.statusCode, revokeLapsed.payload).toBe(204);
  });

  test("reading the access roster writes an audit event naming the resource", async () => {
    const { auditLog } = (
      globalThis as unknown as {
        testServices: {
          auditLog: { createAuditLog: (dto: { projectId?: string; event: unknown }) => Promise<void> };
        };
      }
    ).testServices;
    const ca = await createInternalCa("pki618-audit-ca", InternalCaType.ROOT, creatorToken);
    const auditLogs = vi.spyOn(auditLog, "createAuditLog");
    try {
      const res = await testServer.inject({
        method: "GET",
        url: `/api/v1/cert-manager/resource-access/certificate-authority/${ca.id.toUpperCase()}`,
        headers: { authorization: `Bearer ${creatorToken}` }
      });
      expect(res.statusCode, res.payload).toBe(200);
      expect(auditLogs).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          event: {
            type: EventType.LIST_PKI_RESOURCE_ACCESS,
            metadata: { resourceType: "certificate-authority", resourceId: ca.id, resourceName: ca.name }
          }
        })
      );
    } finally {
      auditLogs.mockRestore();
    }
  });
});
