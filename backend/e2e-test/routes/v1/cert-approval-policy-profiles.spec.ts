// A certificate approval policy names certificate profiles, and a profile can be renamed, detached or deleted after the
// policy is saved. Each test changes a profile through the route a user would, then checks which certificates the
// policy still holds and what the policy says it covers.
import { randomUUID } from "node:crypto";

import {
  down as dropPolicyProfileIds,
  up as backfillPolicyProfileIds
} from "@app/db/migrations/20261222120000_approval-policy-certificate-profile-ids";
import { TableName } from "@app/db/schemas";
import { ResourceMembershipRole } from "@app/db/schemas/models";
import { ApprovalPolicyType, ApproverType } from "@app/services/approval-policy/approval-policy-enums";
import { CertificateRequestStatus } from "@app/services/certificate-common/certificate-constants";

import {
  addApplicationUsers,
  attachApiProfile,
  checkApprovalPolicyMatch,
  createActiveCertManagerProject,
  createApplicationWithApiProfile,
  createApprovalPolicy,
  createCertificateProfile,
  createInternalRootCa,
  deleteCertificate,
  deleteCertificateProfile,
  detachApplicationProfile,
  getApprovalPolicy,
  issueApplicationCertificate,
  renameCertificateProfile,
  renewCertificate,
  revokeCertificate,
  setApprovalPolicyProfiles
} from "../../testUtils/cert-manager";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { overrideLicenseFeatures } from "../../testUtils/license";
import { createProjectMemberUser, deleteUsers } from "../../testUtils/users";

const COMMON_NAME = "policy-profiles.example.com";

const PKI_POLICIES = [
  ["issuance", ApprovalPolicyType.CertRequest, { operation: "issuance" }],
  ["renewal", ApprovalPolicyType.CertRequest, { operation: "renewal" }],
  ["revocation", ApprovalPolicyType.CertRevocation, undefined],
  ["deletion", ApprovalPolicyType.CertDeletion, undefined]
] as const;

type TAction = (typeof PKI_POLICIES)[number][0];
type TPolicyType = (typeof PKI_POLICIES)[number][1];

describe("Certificate approval policies when a profile changes", { timeout: 60_000 }, () => {
  let restoreLicense: () => void;
  let cleanupOrg: () => Promise<void>;
  let authToken = "";
  let projectId = "";
  let caId = "";
  let approverId = "";
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    restoreLicense = overrideLicenseFeatures({ pkiApprovals: true, maxCas: 100, maxInternalCas: 100 });
    const isolated = await createIsolatedOrgAndProject("cert-approval-policy-profiles");
    authToken = isolated.authToken;
    cleanupOrg = isolated.cleanup;
    projectId = await createActiveCertManagerProject(authToken);
    caId = await createInternalRootCa({ projectId, authToken });
    ({ userId: approverId } = await createProjectMemberUser({
      label: "approver",
      orgId: isolated.orgId,
      projectId,
      createdUserIds
    }));
  });

  afterAll(async () => {
    restoreLicense?.();
    await cleanupOrg?.();
    await deleteUsers(createdUserIds);
  });

  const newSlug = () => `renamed-${randomUUID().slice(0, 8)}`;
  const newProfile = () => createCertificateProfile({ projectId, caId, commonNames: [COMMON_NAME], authToken });

  const setUp = async () => {
    const profile = await newProfile();
    const application = await createApplicationWithApiProfile({ projectId, profileId: profile.id, authToken });
    await addApplicationUsers({
      applicationId: application.id,
      userIds: [approverId],
      role: ResourceMembershipRole.Operator,
      authToken
    });
    return { profile, applicationId: application.id };
  };

  const policyDto = (policyType: TPolicyType, applicationId: string, constraints?: Record<string, unknown>) => ({
    policyType,
    applicationId,
    constraints,
    steps: [{ requiredApprovals: 1, approvers: [{ type: ApproverType.User, id: approverId }] }],
    authToken
  });

  const issue = (applicationId: string, profileId: string) =>
    issueApplicationCertificate({ profileId, applicationId, commonName: COMMON_NAME, authToken });

  // Runs the action a policy covers and says whether it waits for approval.
  const isHeld = async (
    action: TAction,
    target: { applicationId: string; profileId: string; certificateId: string }
  ) => {
    if (action === "issuance") {
      const res = await issueApplicationCertificate({ ...target, commonName: COMMON_NAME, authToken }).raw();
      expect(res.statusCode, res.payload).toBe(200);
      return res.json<{ status: string }>().status === CertificateRequestStatus.PENDING_APPROVAL;
    }
    if (action === "renewal") {
      const { status } = await renewCertificate({ certificateId: target.certificateId, authToken });
      return status === CertificateRequestStatus.PENDING_APPROVAL;
    }
    const act = action === "revocation" ? revokeCertificate : deleteCertificate;
    const res = await act({ certificateId: target.certificateId, authToken }).raw();
    expect([200, 202], res.payload).toContain(res.statusCode);
    return res.statusCode === 202;
  };

  const profileNamesOf = async (policyType: TPolicyType, policyId: string) =>
    (await getApprovalPolicy({ policyType, policyId, authToken })).conditions.conditions.flatMap(
      ({ profileNames }) => profileNames
    );

  const storedConditions = async (policyId: string) => {
    const policy = await testDb(TableName.ApprovalPolicies).where({ id: policyId }).first();
    const { conditions } = policy!.conditions as {
      conditions: { profileNames: string[]; profileIds?: string[]; unmatchedProfileNames?: string[] }[];
    };
    return conditions;
  };

  const storeAsPreviousVersion = (policyId: string, profileNames: string[]) =>
    testDb(TableName.ApprovalPolicies)
      .where({ id: policyId })
      .update({ conditions: JSON.stringify({ version: 1, conditions: [{ profileNames }] }) });

  describe.each(PKI_POLICIES)("%s policy", (action, policyType, constraints) => {
    test("still holds a certificate after its profile is renamed, and shows the new name", async () => {
      const { profile, applicationId } = await setUp();
      const certificateId = await issue(applicationId, profile.id);
      const policy = await createApprovalPolicy({
        ...policyDto(policyType, applicationId, constraints),
        profileSlug: profile.slug
      });

      const slug = newSlug();
      await renameCertificateProfile({ profileId: profile.id, slug, authToken });

      expect(await isHeld(action, { applicationId, profileId: profile.id, certificateId })).toBe(true);
      expect(await profileNamesOf(policyType, policy.id)).toEqual([slug]);

      const save = (profileNames: string[]) =>
        setApprovalPolicyProfiles({ policyType, policyId: policy.id, profileNames, authToken }).raw();
      expect((await save([slug])).statusCode).toBe(200);
      expect((await save([profile.slug])).statusCode).toBe(400);

      await testDb(TableName.ApprovalPolicies)
        .where({ id: policy.id })
        .update({
          conditions: JSON.stringify({
            version: 1,
            conditions: [{ profileNames: [profile.slug], profileIds: [profile.id] }]
          })
        });
      await dropPolicyProfileIds(testDb);
      expect(await storedConditions(policy.id)).toEqual([{ profileNames: [slug] }]);
      await backfillPolicyProfileIds(testDb);
      expect(await storedConditions(policy.id)).toEqual([
        { profileNames: [slug], profileIds: [profile.id], unmatchedProfileNames: [] }
      ]);
    });

    test("doesn't hold a different profile that takes the old name", async () => {
      const { profile, applicationId } = await setUp();
      const other = await newProfile();
      await attachApiProfile({ applicationId, profileId: other.id, authToken });
      const certificateId = await issue(applicationId, other.id);
      await createApprovalPolicy({
        ...policyDto(policyType, applicationId, constraints),
        profileSlug: profile.slug
      });

      const slug = newSlug();
      await renameCertificateProfile({ profileId: profile.id, slug, authToken });
      await renameCertificateProfile({ profileId: other.id, slug: profile.slug, authToken });

      expect(await isHeld(action, { applicationId, profileId: other.id, certificateId })).toBe(false);
      const requiresApproval = async (profileName: string) =>
        (
          await checkApprovalPolicyMatch({
            policyType,
            projectId,
            inputs: { profileName, applicationId, ...constraints },
            authToken
          })
        ).requiresApproval;
      expect(await requiresApproval(slug)).toBe(true);
      expect(await requiresApproval(profile.slug)).toBe(false);
      expect(await requiresApproval("web-sever")).toBe(false);
    });

    test("saved by the previous version is held by name, and survives a rename once the migration has run", async () => {
      const { profile, applicationId } = await setUp();
      const [first, second] = [await issue(applicationId, profile.id), await issue(applicationId, profile.id)];
      const policy = await createApprovalPolicy({
        ...policyDto(policyType, applicationId, constraints),
        profileSlug: profile.slug
      });
      const unusedName = newSlug();
      await storeAsPreviousVersion(policy.id, [profile.slug, unusedName]);
      expect(await isHeld(action, { applicationId, profileId: profile.id, certificateId: first })).toBe(true);

      await backfillPolicyProfileIds(testDb);
      await backfillPolicyProfileIds(testDb);

      expect(await storedConditions(policy.id)).toEqual([
        {
          profileNames: [profile.slug, unusedName],
          profileIds: [profile.id],
          unmatchedProfileNames: [unusedName]
        }
      ]);
      const slug = newSlug();
      await renameCertificateProfile({ profileId: profile.id, slug, authToken });
      expect(await isHeld(action, { applicationId, profileId: profile.id, certificateId: second })).toBe(true);
      expect(await profileNamesOf(policyType, policy.id)).toEqual([slug, unusedName]);

      const late = await newProfile();
      await attachApiProfile({ applicationId, profileId: late.id, authToken });
      const [lateFirst, lateSecond] = [await issue(applicationId, late.id), await issue(applicationId, late.id)];
      expect(
        (
          await setApprovalPolicyProfiles({
            policyType,
            policyId: policy.id,
            profileNames: [unusedName],
            authToken
          }).raw()
        ).statusCode
      ).toBe(400);
      await renameCertificateProfile({ profileId: late.id, slug: unusedName, authToken });
      expect(await isHeld(action, { applicationId, profileId: late.id, certificateId: lateFirst })).toBe(true);
      const lateSlug = newSlug();
      await renameCertificateProfile({ profileId: late.id, slug: lateSlug, authToken });
      expect(await isHeld(action, { applicationId, profileId: late.id, certificateId: lateSecond })).toBe(true);
      expect(await storedConditions(policy.id)).toEqual([
        { profileNames: [slug, lateSlug], profileIds: [profile.id, late.id], unmatchedProfileNames: [] }
      ]);
    });

    test("saved by an older instance after the migration still holds a renamed profile", async () => {
      const { profile, applicationId } = await setUp();
      const other = await newProfile();
      const certificateId = await issue(applicationId, profile.id);
      const policy = await createApprovalPolicy({
        ...policyDto(policyType, applicationId, constraints),
        profileSlug: profile.slug
      });
      await storeAsPreviousVersion(policy.id, [profile.slug, other.slug]);

      const slug = newSlug();
      await renameCertificateProfile({ profileId: profile.id, slug, authToken });

      expect(await isHeld(action, { applicationId, profileId: profile.id, certificateId })).toBe(true);
      expect(await storedConditions(policy.id)).toEqual([
        { profileNames: [slug, other.slug], profileIds: [profile.id], unmatchedProfileNames: [other.slug] }
      ]);
      await setApprovalPolicyProfiles({ policyType, policyId: policy.id, profileNames: [slug], authToken });
      expect(await storedConditions(policy.id)).toEqual([{ profileNames: [slug], profileIds: [profile.id] }]);
    });

    test("is refused when it names a profile that isn't attached to the Application", async () => {
      const { profile, applicationId } = await setUp();
      const unattached = await newProfile();
      const policy = await createApprovalPolicy({
        ...policyDto(policyType, applicationId, constraints),
        profileSlug: profile.slug
      });

      for (const profileSlug of [unattached.slug, "web-sever"]) {
        const message = `Certificate profile '${profileSlug}' isn't attached to this Application. Attach it to the Application first, or remove it from the policy.`;
        // eslint-disable-next-line no-await-in-loop
        const created = await createApprovalPolicy({
          ...policyDto(policyType, applicationId, constraints),
          profileSlug
        }).raw();
        expect(created.statusCode, created.payload).toBe(400);
        expect(created.json().message).toBe(message);

        // eslint-disable-next-line no-await-in-loop
        const updated = await setApprovalPolicyProfiles({
          policyType,
          policyId: policy.id,
          profileNames: [profile.slug, profileSlug],
          authToken
        }).raw();
        expect(updated.statusCode, updated.payload).toBe(400);
        expect(updated.json().message).toBe(message);
      }
      expect(await profileNamesOf(policyType, policy.id)).toEqual([profile.slug]);
    });

    test("keeps a detached profile when it's edited, and reads back after that profile is deleted", async () => {
      const { profile, applicationId } = await setUp();
      const added = await newProfile();
      const [first, second] = [await issue(applicationId, profile.id), await issue(applicationId, profile.id)];
      await attachApiProfile({ applicationId, profileId: added.id, authToken });
      const policy = await createApprovalPolicy({
        ...policyDto(policyType, applicationId, constraints),
        profileSlug: profile.slug
      });
      await detachApplicationProfile({ applicationId, profileId: profile.id, authToken });
      // Issuing and renewing need the profile attached, so only these can still happen.
      const actsWithoutProfile = action === "revocation" || action === "deletion";
      const target = { applicationId, profileId: profile.id };
      if (actsWithoutProfile) expect(await isHeld(action, { ...target, certificateId: first })).toBe(true);

      const updated = await setApprovalPolicyProfiles({
        policyType,
        policyId: policy.id,
        profileNames: [profile.slug, added.slug],
        authToken
      });
      expect(updated.conditions.conditions).toEqual([{ profileNames: [profile.slug, added.slug] }]);
      expect((await storedConditions(policy.id))[0].profileIds).toEqual([profile.id, added.id]);

      await setApprovalPolicyProfiles({
        policyType,
        policyId: policy.id,
        profileNames: [profile.slug],
        authToken
      });
      await deleteCertificateProfile({ profileId: profile.id, authToken });
      expect(await profileNamesOf(policyType, policy.id)).toEqual([]);
      if (actsWithoutProfile) expect(await isHeld(action, { ...target, certificateId: second })).toBe(false);
    });
  });
});
