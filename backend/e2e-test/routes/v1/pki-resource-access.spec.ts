import { OrgMembershipRole, ProjectMembershipRole, ResourceMembershipRole } from "@app/db/schemas";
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
        isImplicitAdmin: boolean;
      };
      grants: { id: string; role: string }[];
    };
    expect(creatorAccess.adminCount).toBe(1);
    expect(creatorAccess.callerCapabilities).toEqual({
      canRead: true,
      canEdit: true,
      canDelete: true,
      canManageAccess: true,
      isProjectAdmin: true,
      isImplicitAdmin: false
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
});
