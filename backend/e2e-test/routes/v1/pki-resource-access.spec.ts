import { OrgMembershipRole, PkiResourceRole, ProjectMembershipRole } from "@app/db/schemas";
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

  test("enforces creator Full Access, member implicit Read, Edit vs Full Access tiers, last-holder lock, and unowned Product Admin self-grant", async () => {
    const member = await createProjectMemberUser({
      label: "member",
      orgId,
      projectId,
      createdUserIds
    });
    const otherAdmin = await createProjectAdminUser("other-admin");

    const ca = await createInternalCa("pki618-root-ca", InternalCaType.ROOT, creatorToken);

    // 1. Creator starts as sole permanent Full Access holder.
    const creatorAccessRes = await testServer.inject({
      method: "GET",
      url: `/api/v1/cert-manager/ca/${ca.id}/access?projectId=${projectId}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(creatorAccessRes.statusCode).toBe(200);
    const creatorAccess = JSON.parse(creatorAccessRes.payload) as {
      fullAccessCount: number;
      editCount: number;
      callerCapabilities: { canEdit: boolean; canDelete: boolean; canManageAccess: boolean; tier: string };
      grants: { id: string; role: string }[];
    };
    expect(creatorAccess.fullAccessCount).toBe(1);
    expect(creatorAccess.callerCapabilities.tier).toBe("full-access");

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

    // 3. Unowned Product Admin cannot edit until granting themselves access via Manage Access.
    const adminEditDenied = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/cert-manager/ca/internal/${ca.id}`,
      headers: { authorization: `Bearer ${otherAdmin.token}` },
      body: { projectId, status: "disabled" }
    });
    expect(adminEditDenied.statusCode).toBe(403);

    // 4. Unowned Product Admin can grant temporary Edit to member, and rejects temporary Full Access.
    const tempFullAccessDenied = await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/ca/${ca.id}/access`,
      headers: { authorization: `Bearer ${otherAdmin.token}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId,
        role: PkiResourceRole.FullAccess,
        isTemporary: true,
        temporaryRange: "1h"
      }
    });
    expect(tempFullAccessDenied.statusCode).toBe(400);

    const grantEditRes = await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/ca/${ca.id}/access`,
      headers: { authorization: `Bearer ${otherAdmin.token}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId,
        role: PkiResourceRole.Edit,
        isTemporary: true,
        temporaryRange: "1h"
      }
    });
    expect(grantEditRes.statusCode).toBe(200);
    const editGrantId = (JSON.parse(grantEditRes.payload) as { grant: { id: string } }).grant.id;

    // 5. Member with Edit can update CA status, but cannot toggle delete protection or delete CA.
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

    // 6. Cannot remove the sole permanent Full Access holder.
    const soleHolderId = creatorAccess.grants[0].id;
    const removeSoleDenied = await testServer.inject({
      method: "DELETE",
      url: `/api/v1/cert-manager/ca/${ca.id}/access/${soleHolderId}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(removeSoleDenied.statusCode).toBe(400);
    expect(removeSoleDenied.payload).toContain("At least one permanent Full Access holder must remain");

    // 7. Revert member to Read works.
    const revertMember = await testServer.inject({
      method: "DELETE",
      url: `/api/v1/cert-manager/ca/${ca.id}/access/${editGrantId}`,
      headers: { authorization: `Bearer ${creatorToken}` }
    });
    expect(revertMember.statusCode).toBe(200);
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

    // Create a profile as creator using parentCa + policyA.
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

    // Grant member Edit on the profile ONLY (not on parentCa, otherCa, policyA, or policyB).
    await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/certificate-profiles/${profileId}/access`,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId,
        role: PkiResourceRole.Edit
      }
    });

    // Editing profile description without changing CA or policy succeeds!
    const editUnchangedRes = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/cert-manager/certificate-profiles/${profileId}`,
      headers: { authorization: `Bearer ${member.token}` },
      body: { description: "Updated without touching CA or policy" }
    });
    expect(editUnchangedRes.statusCode).toBe(200);

    // Creating a profile as an unowned Product Admin targeting otherCa fails with specific error naming otherCa.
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

    // Grant otherAdmin Edit on otherCa ONLY; creating profile with policyB fails naming policyB.
    await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/ca/${otherCa.id}/access`,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: otherAdmin.userId,
        role: PkiResourceRole.Edit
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

    // Grant member Edit on interCa ONLY, then try generate-intermediate with parentCa: must name parentCa.
    await testServer.inject({
      method: "POST",
      url: `/api/v1/cert-manager/ca/${interCa.id}/access`,
      headers: { authorization: `Bearer ${creatorToken}` },
      body: {
        actorType: PkiResourceMemberKind.User,
        actorId: member.userId,
        role: PkiResourceRole.Edit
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

    // Filtered list endpoints (?editableOnly=true) return only CAs/policies member has Edit or Full Access on.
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
