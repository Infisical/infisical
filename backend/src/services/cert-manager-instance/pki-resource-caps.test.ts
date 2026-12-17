import knex from "knex";

import { AccessScope, ProjectType, ResourceMembershipRole } from "@app/db/schemas";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { CreateAcmeOrderBodySchema } from "@app/ee/services/pki-acme/pki-acme-schemas";
import { pkiDiscoveryServiceFactory } from "@app/ee/services/pki-discovery/pki-discovery-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { getResourceLimits } from "@app/lib/resource-limits";
import { approvalPolicyDALFactory } from "@app/services/approval-policy/approval-policy-dal";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestStatus
} from "@app/services/approval-policy/approval-policy-enums";
import { approvalPolicyServiceFactory } from "@app/services/approval-policy/approval-policy-service";
import { isLiveCertificate, replacesLiveCertificate } from "@app/services/certificate-common/certificate-quota-fns";
import { validateCertificateRequestLicense } from "@app/services/certificate-common/certificate-utils";
import { certificatePolicyServiceFactory } from "@app/services/certificate-policy/certificate-policy-service";
import { certificateProfileServiceFactory } from "@app/services/certificate-profile/certificate-profile-service";
import { holdCertificateRequestForApproval } from "@app/services/certificate-request/certificate-request-approval-fns";
import { certificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { CertificateRequestStatus } from "@app/services/certificate-request/certificate-request-types";
import { certificateRenewalServiceFactory } from "@app/services/certificate-v3/certificate-renewal-service";
import { certificateDALFactory } from "@app/services/certificate/certificate-dal";
import { pkiApplicationMembershipServiceFactory } from "@app/services/pki-application/pki-application-membership-service";
import { pkiApplicationServiceFactory } from "@app/services/pki-application/pki-application-service";
import { pkiSyncServiceFactory } from "@app/services/pki-sync/pki-sync-service";
import { signerServiceFactory } from "@app/services/signer/signer-service";

const config = vi.hoisted(() => ({ isCloud: true }));

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: config.isCloud }) };
});
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const APP_ID = "app-1";
const CAP = 5;
const actor = { principal: { type: ActorType.USER, id: "user-1" }, org: { id: ORG_ID, rootOrgId: ORG_ID } };
const allowAll = { assert: () => undefined, can: () => true, hasRole: () => true };
const perms = { getProjectPermission: async () => allowAll, getApplicationPermission: async () => allowAll };
const licenseWith = (plan: Record<string, unknown>) => new FakeLicenseService().setPlan(ORG_ID, plan);
const project = { findById: async () => ({ id: PROJECT_ID, orgId: ORG_ID }) };

const countDb = (used: number) => {
  const db = knex({ client: "pg" });
  const client = db.client as {
    acquireConnection: () => Promise<unknown>;
    releaseConnection: (connection: unknown) => Promise<unknown>;
    query: (connection: unknown, statement: unknown) => Promise<unknown>;
  };
  vi.spyOn(client, "acquireConnection").mockResolvedValue({});
  vi.spyOn(client, "releaseConnection").mockResolvedValue(undefined);
  const query = vi.spyOn(client, "query").mockImplementation(async (_connection, statement) => ({
    ...(statement as object),
    response: { rows: [{ count: String(used) }], command: "SELECT" }
  }));
  const dal = { transaction: (cb: (tx: unknown) => unknown) => cb(db) };
  const statement = () => query.mock.calls[0][1] as { sql: string; bindings: unknown[] };
  return { db, dal, query, sql: () => statement().sql, bindings: () => statement().bindings };
};

const settle = (promise: Promise<unknown>) => promise.catch((err: unknown) => err);
const isCapError = (err: unknown) => (err as { name?: string })?.name === "ResourceLimitExceeded";

beforeEach(() => {
  config.isCloud = true;
});

type TDal = ReturnType<typeof countDb>["dal"];
type TCreate = (dto: object, actor: object) => Promise<unknown>;
const CAPPED_CREATES = [
  ["pkiApplicationsPerOrgLimit", pkiApplicationServiceFactory, "pkiApplicationDAL", "createApplication"],
  ["pkiCertificateProfilesPerOrgLimit", certificateProfileServiceFactory, "certificateProfileDAL", "createProfile"],
  ["pkiCertificatePoliciesPerOrgLimit", certificatePolicyServiceFactory, "certificatePolicyDAL", "createPolicy"],
  ["pkiSyncsPerOrgLimit", pkiSyncServiceFactory, "pkiSyncDAL", "createPkiSync"],
  ["pkiSignersPerOrgLimit", signerServiceFactory, "signerDAL", "create"],
  ["pkiDiscoveryJobsPerOrgLimit", pkiDiscoveryServiceFactory, "pkiDiscoveryConfigDAL", "createDiscovery"]
] as const;
const createFrom = (
  index: number,
  dal: TDal,
  licenseService: FakeLicenseService,
  dalOverrides: Record<string, unknown> = {}
) => {
  const [, factory, dalKey, method] = CAPPED_CREATES[index];
  const service = (factory as (deps: never) => Record<string, TCreate>)({
    projectPermissionService: perms,
    applicationPermissionService: perms,
    [dalKey]: {
      ...dal,
      findByNameAndProjectId: vi.fn(),
      findBySlugAndProjectId: vi.fn(),
      findOne: vi.fn(),
      ...dalOverrides
    },
    licenseService
  } as never);
  const dto = { actor, projectId: PROJECT_ID, applicationId: APP_ID, name: "n", data: { slug: "n", name: "n" } };
  return service[method](dto, actor);
};

describe("org-tree create caps", () => {
  test.each(CAPPED_CREATES.map(([field], index) => [field, index] as const))(
    "a create is refused at the %s cap",
    async (field, index) => {
      const plan = { pkiSyncs: true, pkiCodeSigning: true, pkiDiscovery: true, [field]: CAP };
      const err = await settle(createFrom(index, countDb(CAP).dal, licenseWith(plan)));
      expect(isCapError(err)).toBe(true);
      expect((err as { details?: { max: number } }).details?.max).toBe(CAP);
    }
  );

  test.each([
    ["the plan has no value for the cap", true, undefined],
    ["the instance is self-hosted", false, CAP]
  ])("no count query runs when %s", async (_title, isCloud, cap) => {
    config.isCloud = isCloud;
    const { dal, query } = countDb(CAP * 10);
    const err = await settle(createFrom(0, dal, licenseWith({ pkiApplicationsPerOrgLimit: cap })));
    expect(isCapError(err)).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  test("a signer name already taken is reported as taken, not as the cap", async () => {
    const signerIndex = CAPPED_CREATES.findIndex(([field]) => field === "pkiSignersPerOrgLimit");
    const plan = { pkiCodeSigning: true, pkiSignersPerOrgLimit: CAP };
    const { dal, query } = countDb(CAP);
    const err = await settle(createFrom(signerIndex, dal, licenseWith(plan), { findOne: vi.fn(async () => ({})) }));
    expect((err as Error).message).toBe("A signer with the name 'n' already exists in this organization");
    expect(query).not.toHaveBeenCalled();
  });

  test("the count covers the live Certificate Manager projects of the whole org tree", async () => {
    const { dal, sql, bindings } = countDb(0);
    await settle(createFrom(0, dal, licenseWith({ pkiApplicationsPerOrgLimit: CAP })));
    expect(sql()).toContain('"rootOrgId"');
    expect(sql()).toMatch(/"deleteAfter" is null/);
    expect(sql()).toMatch(/"type" = \?/);
    expect(bindings()).toContain(ProjectType.CertificateManager);
  });
});

describe("PKI approval policy cap", () => {
  const create = (type: ApprovalPolicyType, countPkiPoliciesInOrgTree = vi.fn(async () => CAP)) =>
    approvalPolicyServiceFactory({
      approvalPolicyDAL: { countPkiPoliciesInOrgTree, transaction: vi.fn().mockRejectedValue(new Error("saved")) },
      projectPermissionService: perms,
      licenseService: licenseWith({ pkiApprovals: true, pkiApprovalPoliciesPerOrgLimit: CAP }),
      resources: { [type]: {} }
    } as never).create(
      type,
      { scope: ApprovalPolicyScope.Project, scopeId: PROJECT_ID, name: "p", conditions: [], steps: [] } as never,
      { type: ActorType.USER, id: "user-1", orgId: ORG_ID } as never
    );

  test("a certificate approval policy is refused at the cap", async () => {
    expect(isCapError(await settle(create(ApprovalPolicyType.CertRequest)))).toBe(true);
  });

  test("a second policy for a scope that allows one is told so, not refused at the cap", async () => {
    const count = vi.fn(async () => CAP);
    const err = await settle(
      approvalPolicyServiceFactory({
        approvalPolicyDAL: { countPkiPoliciesInOrgTree: count, findOne: async () => ({ name: "existing" }) },
        pkiApplicationDAL: { findById: async () => ({ id: APP_ID, projectId: PROJECT_ID }) },
        projectPermissionService: perms,
        applicationPermissionService: perms,
        licenseService: licenseWith({ pkiApprovals: true, pkiApprovalPoliciesPerOrgLimit: CAP }),
        resources: { [ApprovalPolicyType.CertRequest]: { singlePolicyPerScope: true } }
      } as never).create(
        ApprovalPolicyType.CertRequest,
        { scope: ApprovalPolicyScope.PkiApplication, scopeId: APP_ID, name: "p", conditions: [], steps: [] } as never,
        { type: ActorType.USER, id: "user-1", orgId: ORG_ID } as never
      )
    );
    expect((err as Error).message).toContain("An approval policy named 'existing' already governs this scope");
    expect(count).not.toHaveBeenCalled();
  });

  test("a secrets approval policy is never counted", async () => {
    const count = vi.fn(async () => CAP);
    expect(isCapError(await settle(create(ApprovalPolicyType.SecretAccess, count)))).toBe(false);
    expect(count).not.toHaveBeenCalled();
  });
});

test("pending requests count those awaiting an open approval, validation or issuance, not rows with neither a CA nor a CSR", async () => {
  const { db, sql, bindings } = countDb(0);
  await certificateRequestDALFactory(db as never).countPendingInOrgTree(ORG_ID);
  expect(sql()).toMatch(
    /"status" = \? or \("status" = \? and "approvalRequestId" in \(select "id" from "approval_requests" where "status" = \? and \("expiresAt" is null or "expiresAt" > CURRENT_TIMESTAMP\)\)\) or \("status" = \? and \("caId" is not null or "csr" is not null\)\)/
  );
  expect(bindings().slice(0, 4)).toEqual([
    CertificateRequestStatus.PENDING_VALIDATION,
    CertificateRequestStatus.PENDING_APPROVAL,
    ApprovalRequestStatus.Pending,
    CertificateRequestStatus.PENDING
  ]);
});

test.each([
  [
    "certificates per application count only live ones: active, not deleted, revoked, renewed away or expired",
    (db: never) => certificateDALFactory(db).countByApplication(PROJECT_ID, APP_ID),
    /"projectId" = \? and "applicationId" = \?.*"status" = \?.*"deletedAt" is null and "revokedAt" is null and "renewedByCertificateId" is null and "notAfter" > CURRENT_TIMESTAMP/
  ],
  [
    "certificates per profile count only live ones issued outside an application",
    (db: never) => certificateDALFactory(db).countByProfileWithoutApplication(PROJECT_ID, "profile-1"),
    /"projectId" = \? and "profileId" = \? and "applicationId" is null.*"status" = \?.*"deletedAt" is null and "revokedAt" is null and "renewedByCertificateId" is null and "notAfter" > CURRENT_TIMESTAMP/
  ],
  [
    "PKI approval policies leave out the ones a signer owns",
    (db: never) => approvalPolicyDALFactory(db).countPkiPoliciesInOrgTree(ORG_ID),
    /"scopeType" is null or not "scopeType" = \?/
  ]
])("%s", async (_title, count, expected) => {
  const { db, sql } = countDb(0);
  await count(db as never);
  expect(sql()).toMatch(expected);
});

describe("members per application cap", () => {
  const membershipService = (
    countResourceMembers: number,
    transaction: (cb: (tx: object) => unknown) => unknown = vi.fn(),
    existingAppMembers: object[] = [],
    create = vi.fn()
  ) =>
    pkiApplicationMembershipServiceFactory({
      pkiApplicationDAL: { findById: async () => ({ id: APP_ID, projectId: PROJECT_ID }) },
      membershipDAL: {
        find: vi.fn(async (filter: { scope?: string; scopeResourceType?: string }) => {
          if (filter.scopeResourceType) return existingAppMembers;
          return filter.scope === AccessScope.Project
            ? [{ actorUserId: "u1" }, { actorUserId: "u2" }]
            : [{ isActive: true }];
        }),
        countResourceMembers: async () => countResourceMembers,
        create,
        transaction
      },
      applicationPermissionService: perms,
      licenseService: licenseWith({ pkiMembersPerApplicationLimit: CAP })
    } as never);
  const dto = { applicationId: APP_ID, role: ResourceMembershipRole.Operator, projectId: PROJECT_ID, actor };

  const runInTransaction = (cb: (tx: object) => unknown) => cb({});

  test("a member is refused at the cap and no membership is written", async () => {
    const create = vi.fn();
    const err = await settle(
      membershipService(CAP, runInTransaction, [], create).addMember({ ...dto, userId: "u" } as never)
    );
    expect(isCapError(err)).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  test("re-adding an existing member at the cap is told they are already a member", async () => {
    const err = await settle(
      membershipService(CAP, runInTransaction, [{ id: "m-1" }]).addMember({ ...dto, userId: "u" } as never)
    );
    expect((err as Error).message).toBe("This user is already a member of this Application.");
  });

  test("a batch of users that would pass the cap is refused before any membership is written", async () => {
    const transaction = vi.fn();
    const err = await settle(
      membershipService(CAP - 1, transaction).addUserMembers({ ...dto, userIds: ["u1", "u2"], emails: [] } as never)
    );
    expect((err as { details?: { adding: number } }).details?.adding).toBe(2);
    expect((err as Error).message).toContain(
      `Adding these 2 members would take this application past the maximum of ${CAP} members`
    );
    expect(transaction).not.toHaveBeenCalled();
  });

  test("a batch at a full application is told to remove members, not to add fewer", async () => {
    const err = await settle(
      membershipService(CAP).addUserMembers({ ...dto, userIds: ["u1", "u2"], emails: [] } as never)
    );
    expect((err as Error).message).toBe(
      `This application already has the maximum of ${CAP} members. Remove members who no longer need access before adding another.`
    );
  });
});

describe("pending certificate request cap", () => {
  test("a request held for approval is refused at the cap before any request row is created", async () => {
    const createCertificateRequest = vi.fn();
    const resourceLimits = await getResourceLimits(
      licenseWith({ pkiPendingCertificateRequestsPerOrgLimit: CAP }),
      ORG_ID
    );
    const err = await settle(
      holdCertificateRequestForApproval(
        { certificateRequestDAL: { countPendingInOrgTree: async () => CAP }, approvalPolicyService: {} } as never,
        { organizationId: ORG_ID, resourceLimits, createCertificateRequest } as never
      )
    );
    expect(isCapError(err)).toBe(true);
    expect(createCertificateRequest).not.toHaveBeenCalled();
  });
});

test.each([
  ["an active unexpired certificate", {}, true],
  ["an expired certificate", { notAfter: new Date(Date.now() - 1000) }, false],
  ["a revoked certificate", { status: "revoked", revokedAt: new Date() }, false],
  ["a deleted certificate", { deletedAt: new Date() }, false],
  ["a certificate already renewed", { renewedByCertificateId: "cert-2" }, false]
])("%s counts toward the live certificate cap: %s", (_title, overrides, expected) => {
  const live = {
    status: "active",
    revokedAt: null,
    renewedByCertificateId: null,
    notAfter: new Date(Date.now() + 60_000)
  };
  expect(isLiveCertificate({ ...live, ...overrides })).toBe(expected);
});

describe("a renewal replaces the certificate at the end of its renewal chain", () => {
  const future = new Date(Date.now() + 60_000);
  const past = new Date(Date.now() - 1000);
  const cert = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    status: "active",
    revokedAt: null,
    renewedByCertificateId: null,
    notAfter: future,
    ...overrides
  });
  const dalOf = (certs: ReturnType<typeof cert>[]) => ({
    primaryNode: () => undefined,
    findById: async (id: string) => certs.find((c) => c.id === id)
  });

  test.each([
    ["a live certificate with no successor", [cert("a")], true],
    ["an expired certificate with no successor", [cert("a", { notAfter: past })], false],
    ["a certificate already renewed to a live one", [cert("a", { renewedByCertificateId: "b" }), cert("b")], true],
    [
      "a certificate renewed twice, ending in a live one",
      [cert("a", { renewedByCertificateId: "b" }), cert("b", { renewedByCertificateId: "c" }), cert("c")],
      true
    ],
    [
      "a certificate already renewed to an expired one",
      [cert("a", { renewedByCertificateId: "b" }), cert("b", { notAfter: past })],
      false
    ],
    [
      "a certificate already renewed to a deleted one",
      [cert("a", { renewedByCertificateId: "b" }), cert("b", { deletedAt: new Date() })],
      false
    ],
    [
      "a renewal chain that loops",
      [cert("a", { renewedByCertificateId: "b" }), cert("b", { renewedByCertificateId: "a" })],
      false
    ]
  ])("%s", async (_title, certs, expected) => {
    expect(await replacesLiveCertificate(dalOf(certs) as never, "a")).toBe(expected);
  });
});

describe("certificates per application cap", () => {
  const validate = (used: number, applicationId: string | null = APP_ID, profileId: string | null = null) =>
    validateCertificateRequestLicense({
      request: { commonName: "a.example.test" },
      projectId: PROJECT_ID,
      projectDAL: project,
      licenseService: licenseWith({ pkiCertificatesPerApplicationLimit: CAP }),
      applicationId,
      profileId,
      certificateDAL: { countByApplication: async () => used, countByProfileWithoutApplication: async () => used }
    } as never);

  test("issuance into an application at the cap is refused, and a certificate with neither an application nor a profile is not counted", async () => {
    await expect(validate(CAP)).rejects.toMatchObject({ name: "ResourceLimitExceeded" });
    await expect(validate(CAP, null)).resolves.toBeUndefined();
  });

  test("issuance from a profile with no application is refused once the profile holds the cap", async () => {
    const err = await settle(validate(CAP, null, "profile-1"));
    expect(isCapError(err)).toBe(true);
    expect((err as Error).message).toContain("This certificate profile already holds the maximum");
    await expect(validate(CAP - 1, null, "profile-1")).resolves.toBeUndefined();
  });

  const renewalAtCap = (
    resolveApplicationIdForProfile = vi.fn(),
    notAfter = new Date(Date.now() + 24 * 60 * 60 * 1000)
  ) => {
    const certificate = {
      id: "cert-1",
      projectId: PROJECT_ID,
      applicationId: APP_ID,
      profileId: "profile-1",
      status: "active",
      notAfter
    };
    const certificateDAL = {
      findById: async () => certificate,
      findByIdForUpdate: async () => certificate,
      getOriginatingRequestByCertId: async () => ({ exists: false }),
      countByApplication: vi.fn(async () => CAP),
      countByProfileWithoutApplication: vi.fn(async () => CAP),
      updateById: vi.fn(),
      transaction: (cb: (tx: object) => unknown) => cb({})
    };
    const service = certificateRenewalServiceFactory({
      certificateDAL,
      certificateProfileDAL: { findByIdWithConfigs: async () => ({ id: "profile-1", projectId: PROJECT_ID }) },
      certificateSecretDAL: { findOne: async () => ({}) },
      approvalPolicyService: { matchPolicy: async () => null },
      approvalPolicyDAL: { findByProjectId: async () => [] },
      projectDAL: project,
      licenseService: licenseWith({ pkiCertificatesPerApplicationLimit: CAP }),
      resolveApplicationIdForProfile
    } as never);
    return { certificateDAL, service };
  };

  test("renewing a certificate in an application at the cap is never counted or refused by the cap", async () => {
    const { certificateDAL, service } = renewalAtCap();
    const err = await settle(
      service.renewCertificate({ certificateId: "cert-1", internal: true, organizationId: ORG_ID })
    );
    expect(isCapError(err)).toBe(false);
    expect(certificateDAL.countByApplication).not.toHaveBeenCalled();
  });

  test("renewing an expired certificate in an application at the cap is refused like a new one and recorded as the renewal error", async () => {
    const { certificateDAL, service } = renewalAtCap(vi.fn(), new Date(Date.now() - 1000));
    const err = await settle(
      service.renewCertificate({ certificateId: "cert-1", internal: true, organizationId: ORG_ID })
    );
    expect(isCapError(err)).toBe(true);
    expect(certificateDAL.updateById).toHaveBeenCalledWith("cert-1", { renewalError: expect.any(String) as string });
  });

  test("a caller who may not renew the certificate never reaches the cap or records a renewal error", async () => {
    const { certificateDAL, service } = renewalAtCap(vi.fn().mockRejectedValue(new Error("forbidden")));
    const renewal = { certificateId: "cert-1", actor: { ...actor, audit: { origin: () => ({}) } } };
    const err = await settle(service.renewCertificate(renewal as never));
    expect((err as Error).message).toBe("forbidden");
    expect(certificateDAL.countByApplication).not.toHaveBeenCalled();
    expect(certificateDAL.updateById).not.toHaveBeenCalled();
  });
});

test("an ACME order is bounded to 100 identifiers", () => {
  const order = (count: number) => ({
    identifiers: Array.from({ length: count }, (_, i) => ({ type: "dns", value: `h${i}.example.test` }))
  });
  expect(CreateAcmeOrderBodySchema.safeParse(order(100)).success).toBe(true);
  expect(CreateAcmeOrderBodySchema.safeParse(order(101)).success).toBe(false);
});
