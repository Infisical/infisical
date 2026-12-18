import { AsnConvert } from "@peculiar/asn1-schema";
import { AlgorithmIdentifier, Certificate } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";
import { Knex } from "knex";
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import {
  ApplicationCertificatePermissionActions,
  ApplicationPermissionSub
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import type { TApprovalRequestView } from "@app/domains/platform/approvals/ce/module";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";
import { EventType, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { COMPOSITE_COMBINATIONS, generateCompositeKeyPair } from "@app/lib/crypto/pqc/composite";
import { registerPqcAlgorithms } from "@app/lib/crypto/pqc/pqc-algorithm";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { encodePkcs8, encodeSpki } from "@app/lib/crypto/pqc/pqc-utils";
import { BadRequestError, ForbiddenRequestError, NotFoundError, PermissionBoundaryError } from "@app/lib/errors";
import {
  ApprovalPolicyType,
  ApprovalRequestStatus,
  ApproverType
} from "@app/services/approval-policy/approval-policy-enums";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { CertificateChangeVia } from "@app/services/certificate-common/certificate-change-attribution";
import {
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "@app/services/certificate-common/certificate-constants";
import { IssuerType } from "@app/services/certificate-profile/certificate-profile-types";

import { revocationReasonToCrlCode } from "./certificate-fns";
import { certificateServiceFactory } from "./certificate-service";
import {
  CertificateDeletionStatus,
  CertificateRevocationSource,
  CertificateRevocationStatus,
  CertStatus,
  CrlReason
} from "./certificate-types";

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: false }) };
});

const deployBot = () =>
  Identity.restore({
    id: "identity-1",
    name: "deploy-bot",
    orgId: "org-1",
    projectId: null,
    hasDeleteProtection: false,
    authMethod: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    version: "1"
  });

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/domains/lib/transactions/legacy-transaction", () => ({ sealKnexTransaction: (trx: unknown) => trx }));

type TDeps = Parameters<typeof certificateServiceFactory>[0];

const tx = {} as Knex;
const primaryDb = { node: "primary" } as unknown as Knex;
const deletedAt = new Date("2026-10-21T12:00:00.000Z");

const liveCertificate = {
  id: "cert-1",
  projectId: "project-1",
  applicationId: null,
  commonName: "web.example.com",
  friendlyName: "web",
  serialNumber: "0a1b",
  status: CertStatus.ACTIVE,
  notBefore: new Date("2026-01-01T00:00:00.000Z"),
  notAfter: new Date("2099-01-01T00:00:00.000Z"),
  fingerprintSha256: "AA:BB",
  source: null,
  deletedAt: null
};

const actor = {
  actor: {
    principal: { type: ActorType.USER, id: "user-1", authMethod: null },
    org: { id: "org-1" },
    audit: { origin: () => ({ userAgentType: UserAgentType.WEB }) }
  } as unknown as TActorContext
};

const buildService = (permission = Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] })) => {
  const certificateDAL = {
    findById: vi.fn().mockResolvedValue(liveCertificate),
    findByIdForUpdate: vi.fn().mockResolvedValue(liveCertificate),
    update: vi
      .fn()
      .mockImplementation(async (_filter: unknown, data: Record<string, unknown>) => [{ ...liveCertificate, ...data }]),
    transaction: vi.fn().mockImplementation(async (run: (trx: Knex) => Promise<unknown>) => run(tx)),
    lockSerialNumber: vi.fn().mockResolvedValue(undefined),
    primaryNode: vi.fn().mockReturnValue(tx)
  };
  const certificateBodyDAL = { delete: vi.fn().mockResolvedValue([]) };
  const certificateSecretDAL = { delete: vi.fn().mockResolvedValue([]) };
  const pkiCollectionItemDAL = { delete: vi.fn().mockResolvedValue([]) };
  const certificateSyncDAL = { find: vi.fn().mockResolvedValue([]) };
  const signerDAL = { findOne: vi.fn().mockResolvedValue(undefined) };
  const projectDAL = { findById: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) };

  const deps = {
    certificateDAL,
    projectDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    pkiCollectionItemDAL,
    certificateSyncDAL,
    signerDAL,
    resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]) },
    projectPermissionService: {
      getProjectPermission: vi.fn().mockResolvedValue(permission)
    },
    pkiApplicationDAL: { findById: vi.fn() },
    pkiSyncDAL: { find: vi.fn().mockResolvedValue([]) },
    certificateRequestDAL: { update: vi.fn().mockResolvedValue([]) },
    pkiSyncQueue: {},
    auditLogService: { createAuditLog: vi.fn() },
    usageMeteringService: { emit: vi.fn() }
  } as unknown as TDeps;

  return {
    service: certificateServiceFactory(deps),
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    pkiCollectionItemDAL,
    certificateSyncDAL,
    signerDAL,
    projectDAL
  };
};

describe("certificateService.deleteCert", () => {
  let ctx: ReturnType<typeof buildService>;

  beforeEach(() => {
    ctx = buildService();
  });

  it("answers a certificate in another organization like a missing one and deletes nothing", async () => {
    ctx.projectDAL.findById.mockResolvedValue({ id: "project-1", orgId: "org-2" });

    await expect(ctx.service.deleteCert({ id: "cert-1", ...actor })).rejects.toThrow(
      "Certificate with ID 'cert-1' not found."
    );
    expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
  });

  it("keeps the row and its sync links, stamps who deleted it, and removes its material and collection items", async () => {
    ctx.certificateSyncDAL.find.mockResolvedValue([{ pkiSyncId: "sync-1" }, { pkiSyncId: "sync-1" }]);

    const result = await ctx.service.deleteCert({
      id: "cert-1",
      ...actor,
      auditLogInfo: { userAgentType: UserAgentType.TERRAFORM } as never
    });

    expect(ctx.certificateDAL.update).toHaveBeenCalledWith(
      { $in: { id: ["cert-1"] }, deletedAt: null },
      expect.objectContaining({
        deletedByActorType: ActorType.USER,
        deletedByActorId: "user-1",
        deletedAt: expect.any(Date) as Date
      }),
      tx
    );
    expect(ctx.certificateBodyDAL.delete).toHaveBeenCalledWith({ $in: { certId: ["cert-1"] } }, tx);
    expect(ctx.certificateSecretDAL.delete).toHaveBeenCalledWith({ $in: { certId: ["cert-1"] } }, tx);
    expect(ctx.pkiCollectionItemDAL.delete).toHaveBeenCalledWith({ $in: { certId: ["cert-1"] } }, tx);
    expect(ctx.certificateSyncDAL.find).toHaveBeenCalledWith({ $in: { certificateId: ["cert-1"] } }, { tx });
    expect(result.statusAtDeletion).toBe(CertStatus.ACTIVE);
  });

  it("refuses a second delete with the date of the first one", async () => {
    ctx.certificateDAL.findById.mockResolvedValue({ ...liveCertificate, deletedAt });

    await expect(ctx.service.deleteCert({ id: "cert-1", ...actor })).rejects.toThrow(
      "Certificate 'web' was already deleted on 2026-10-21T12:00:00.000Z."
    );
    expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
  });

  it("refuses when a concurrent delete committed first", async () => {
    ctx.certificateDAL.findByIdForUpdate.mockResolvedValue({ ...liveCertificate, deletedAt });

    await expect(ctx.service.deleteCert({ id: "cert-1", ...actor })).rejects.toThrow("was already deleted");
    expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
    expect(ctx.certificateBodyDAL.delete).not.toHaveBeenCalled();
  });

  it("refuses to delete a certificate a code signing signer uses", async () => {
    ctx.signerDAL.findOne.mockResolvedValue({ id: "signer-1" });

    await expect(ctx.service.deleteCert({ id: "cert-1", ...actor })).rejects.toThrow(
      "Cannot delete certificate because it is currently in use by a code signing signer"
    );
    expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
  });
});

type TMock = Mock<(...args: never[]) => unknown>;

// Revocation and deletion open, refuse and replace approval requests through the same code, so they share these rules.
type TPermissionRules = { action: string | string[]; subject: string }[];

type TCertificateActionCase = {
  label: string;
  noun: string;
  verb: string;
  policyName: string;
  requestAction: string;
  actPermissions: TPermissionRules;
  cannotActPermissions: TPermissionRules;
  pendingStatus: string;
  actedStatus: string;
  build: (opts?: { applicationPermissions?: TPermissionRules }) => {
    act: () => Promise<{ status: string }>;
    findPending: TMock;
    otherFindPending?: TMock;
    approvalPolicyService: { matchPolicy: TMock };
    approvalRequestService: { createRequestFromPolicy: TMock; within: TMock };
    certificateActionRequestChecks: { findUndecidableRequestIds: TMock };
    lifecycleTx: { lockRequest: TMock; closePendingRequest: TMock };
    auditLogService: { createAuditLog: TMock };
    untouched: () => boolean;
  };
};

const describeCertificateActionRequestRules = (c: TCertificateActionCase) => {
  describe(`${c.noun} requests`, () => {
    it.each([
      [
        "a step has nobody who can approve",
        [{ requiredApprovals: 1, approvers: [{ type: ApproverType.Group, id: "group-1" }], approverCount: 0 }],
        `${c.label} approval policy '${c.policyName}' has no approvers who can approve on step 1, so nobody could approve this request. Ask an Application Admin to add approvers with an Admin or Operator role to the policy.`
      ],
      [
        "a step requires more approvals than people who can approve it",
        [
          { requiredApprovals: 1, approvers: [{ type: ApproverType.User, id: "user-2" }], approverCount: 1 },
          { requiredApprovals: 2, approvers: [{ type: ApproverType.Group, id: "group-1" }], approverCount: 1 }
        ],
        `${c.label} approval policy '${c.policyName}' requires 2 approvals on step 2 but has only 1 approver who can approve, so this request could never be approved. Ask an Application Admin to add approvers or lower the step's required approvals.`
      ]
    ])("refuses to open a request nobody could approve when %s", async (_label, steps, message) => {
      const ctx = c.build();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue({ id: "policy-1", name: c.policyName, steps });

      await expect(ctx.act()).rejects.toThrow(new BadRequestError({ message }));
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(ctx.untouched()).toBe(true);
    });

    it("refuses a second request while one is still waiting for approval", async () => {
      const ctx = c.build();
      ctx.findPending.mockResolvedValue({ id: "approval-request-0", expiresAt: new Date(Date.now() + 60_000) });

      await expect(ctx.act()).rejects.toThrow(
        new BadRequestError({
          message: `A ${c.noun} of certificate '${liveCertificate.friendlyName}' is already waiting for approval.`
        })
      );
      expect(ctx.findPending).toHaveBeenCalledWith({ certificateId: "cert-1", projectId: "project-1" }, tx);
      if (ctx.otherFindPending) expect(ctx.otherFindPending).not.toHaveBeenCalled();
      expect(ctx.lifecycleTx.lockRequest).toHaveBeenCalledWith("approval-request-0");
      expect(ctx.certificateActionRequestChecks.findUndecidableRequestIds).toHaveBeenCalledWith(
        `cert-${c.noun}`,
        [expect.objectContaining({ id: "approval-request-0" })],
        tx
      );
      expect(ctx.lifecycleTx.closePendingRequest).not.toHaveBeenCalled();
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(ctx.untouched()).toBe(true);
    });

    it("expires a lapsed pending request and opens a new one", async () => {
      const ctx = c.build();
      ctx.findPending.mockResolvedValue({ id: "approval-request-0", expiresAt: new Date(Date.now() - 60_000) });

      const result = await ctx.act();

      expect(ctx.lifecycleTx.closePendingRequest).toHaveBeenCalledWith(
        "approval-request-0",
        ApprovalRequestStatus.Expired
      );
      expect(ctx.certificateActionRequestChecks.findUndecidableRequestIds).not.toHaveBeenCalled();
      expect(ctx.auditLogService.createAuditLog).not.toHaveBeenCalled();
      expect(ctx.approvalRequestService.createRequestFromPolicy).toHaveBeenCalledTimes(1);
      expect(result.status).toBe(c.pendingStatus);
    });
  });

  describe(`${c.noun} permissions`, () => {
    const canOnlyRequest = [{ action: c.requestAction, subject: "certificates" }];

    it(`opens an approval request for an actor who can only request a ${c.noun}`, async () => {
      const ctx = c.build({ applicationPermissions: canOnlyRequest });

      const result = await ctx.act();

      expect(result.status).toBe(c.pendingStatus);
      expect(ctx.approvalRequestService.createRequestFromPolicy).toHaveBeenCalledTimes(1);
      expect(ctx.untouched()).toBe(true);
    });

    it(`tells an actor who can only request a ${c.noun} that no policy covers the certificate and to ask an Application Admin`, async () => {
      const ctx = c.build({ applicationPermissions: canOnlyRequest });
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);

      const error = await ctx.act().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ForbiddenRequestError);
      expect((error as Error).message).toBe(
        `Certificate '${liveCertificate.friendlyName}' isn't covered by a ${c.noun} approval policy, so you need permission to ${c.verb} it directly. Ask an Application Admin to ${c.verb} it.`
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(ctx.untouched()).toBe(true);
    });

    it(`holds the ${c.noun} for an actor who can ${c.verb} when a policy covers the certificate`, async () => {
      const ctx = c.build({ applicationPermissions: c.actPermissions });

      const result = await ctx.act();

      expect(result.status).toBe(c.pendingStatus);
      expect(ctx.untouched()).toBe(true);
    });

    it(`acts at once for an actor who can ${c.verb} when no policy covers the certificate`, async () => {
      const ctx = c.build({ applicationPermissions: c.actPermissions });
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);

      const result = await ctx.act();

      expect(result.status).toBe(c.actedStatus);
      expect(ctx.untouched()).toBe(false);
    });

    it(`refuses an actor who can neither ${c.verb} nor request a ${c.noun}, the same way whether or not a policy applies`, async () => {
      const covered = c.build({ applicationPermissions: c.cannotActPermissions });
      const uncovered = c.build({ applicationPermissions: c.cannotActPermissions });
      uncovered.approvalPolicyService.matchPolicy.mockResolvedValue(null);

      const [coveredError, uncoveredError] = await Promise.all(
        [covered, uncovered].map((ctx) => ctx.act().catch((error: unknown) => error))
      );

      for (const error of [coveredError, uncoveredError]) {
        expect(error instanceof PermissionDeniedError || error instanceof ForbiddenRequestError).toBe(true);
      }
      expect((coveredError as Error).message).toBe((uncoveredError as Error).message);
      for (const ctx of [covered, uncovered]) {
        expect(ctx.approvalPolicyService.matchPolicy).not.toHaveBeenCalled();
        expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
        expect(ctx.untouched()).toBe(true);
      }
    });
  });
};

// An approved revocation or deletion runs through the same runner, which checks the requester as themselves first.
type TApprovedCertificateActionCase = {
  noun: string;
  requestAction: string;
  failedEvent: EventType;
  build: () => {
    approve: (requester?: Record<string, unknown>) => Promise<void>;
    acted: () => boolean;
    markAlreadyDone: () => void;
    failCertificateRead: () => void;
    orgDAL: { findById: TMock; findMembership: TMock; findActorsWithActiveOrgAccess: TMock };
    applicationPermissionService: { getApplicationPermission: TMock };
    userDAL: { findById: TMock; find: TMock };
    actorContextService: { forPrincipal: TMock };
    approvalLifecycleService: { notifyApprovedActionFailed: TMock };
    auditEvents: () => { type: EventType; metadata: Record<string, unknown> }[];
  };
};

const describeApprovedCertificateActionRequesterChecks = (c: TApprovedCertificateActionCase) => {
  describe(`the requester of an approved ${c.noun}`, () => {
    const noLongerAllowed = (requester: string) =>
      `'${requester}' can no longer request ${c.noun} of certificates in Application 'web', so the approved ${c.noun} didn't run. Someone who can still request it has to request it again.`;

    const expectRefused = (ctx: ReturnType<TApprovedCertificateActionCase["build"]>, reason: string) => {
      expect(ctx.acted()).toBe(false);
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: c.failedEvent,
          metadata: expect.objectContaining({ error: reason }) as unknown
        })
      ]);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(expect.anything(), reason);
    };

    it("is checked as themselves, in the request's project and Application, before the action runs", async () => {
      const ctx = c.build();

      await ctx.approve();

      expect(ctx.acted()).toBe(true);
      expect(ctx.actorContextService.forPrincipal).toHaveBeenCalledWith({
        principal: expect.objectContaining({ type: ActorType.USER, id: "user-1" }) as unknown,
        orgId: "org-1"
      });
      expect(ctx.applicationPermissionService.getApplicationPermission).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "project-1", applicationId: "app-1" }),
        { readFrom: ReadFrom.Primary }
      );
    });

    it.each([
      ["only the request action", [{ action: c.requestAction, subject: "certificates" }]],
      ["only the direct action", [{ action: "delete", subject: "certificates" }]]
    ])("still gets the action done when they have %s", async (_label, rules) => {
      const ctx = c.build();
      ctx.applicationPermissionService.getApplicationPermission.mockResolvedValue(Permission.fromRules({ rules }));

      await ctx.approve();

      expect(ctx.acted()).toBe(true);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });

    it.each([
      ["the Application", "You are not a member of this certificate-application."],
      ["the organization", "You are not a member of this organization."]
    ])("refuses a requester who is no longer a member of %s", async (_label, message) => {
      const ctx = c.build();
      ctx.applicationPermissionService.getApplicationPermission.mockRejectedValue(
        new PermissionDeniedError({ message })
      );

      await ctx.approve();

      expectRefused(ctx, noLongerAllowed("Ada Lovelace"));
    });

    it("refuses a requester whose role no longer has the request or the direct action", async () => {
      const ctx = c.build();
      ctx.applicationPermissionService.getApplicationPermission.mockResolvedValue(
        Permission.fromRules({ rules: [{ action: ["read", "list"], subject: "certificates" }] })
      );

      await ctx.approve();

      expectRefused(ctx, noLongerAllowed("Ada Lovelace"));
    });

    it("refuses a machine identity requester that lost access, checking it as the identity", async () => {
      const ctx = c.build();
      ctx.applicationPermissionService.getApplicationPermission.mockResolvedValue(
        Permission.fromRules({ rules: [{ action: ["read", "list"], subject: "certificates" }] })
      );

      await ctx.approve({
        requesterId: null,
        requesterEmail: "",
        requesterName: "deploy-bot",
        machineIdentityId: "identity-1"
      });

      expect(ctx.actorContextService.forPrincipal).toHaveBeenCalledWith({
        principal: expect.objectContaining({ type: ActorType.IDENTITY, id: "identity-1" }) as unknown,
        orgId: "org-1"
      });
      expectRefused(ctx, noLongerAllowed("deploy-bot"));
    });

    it("refuses a requester whose ID the deletion cleared", async () => {
      const ctx = c.build();

      await ctx.approve({ requesterId: null, machineIdentityId: null });

      expectRefused(
        ctx,
        `'Ada Lovelace', who requested this ${c.noun}, was deleted, so the approved ${c.noun} didn't run. Someone who can still request it has to request it again.`
      );
      expect(ctx.applicationPermissionService.getApplicationPermission).not.toHaveBeenCalled();
    });

    const noOrgAccess = (requester: string) =>
      `'${requester}' can no longer sign in to the organization, so the approved ${c.noun} didn't run. Someone who can still request it has to request it again.`;

    it("refuses a requester deactivated in the organization, though their Application role is unchanged", async () => {
      const ctx = c.build();
      ctx.orgDAL.findMembership.mockResolvedValue([{ actorUserId: "user-1", isActive: false, status: "accepted" }]);

      await ctx.approve();

      expectRefused(ctx, noOrgAccess("Ada Lovelace"));
    });

    it("lets a requester who reaches the organization only through a group still get the action done", async () => {
      const ctx = c.build();
      ctx.orgDAL.findMembership.mockResolvedValue([]);
      ctx.userDAL.find.mockResolvedValue([{ id: "user-1", isAccepted: true }]);

      await ctx.approve();

      expect(ctx.acted()).toBe(true);
    });

    it.each([
      ["only through a group, with an account they never accepted", [], [{ id: "user-1", isAccepted: false }]],
      [
        "with an org membership still at the invited stage",
        [{ actorUserId: "user-1", isActive: true, status: "invited" }],
        []
      ]
    ])("refuses a requester who reaches the organization %s", async (_label, memberships, users) => {
      const ctx = c.build();
      ctx.orgDAL.findMembership.mockResolvedValue(memberships);
      ctx.userDAL.find.mockResolvedValue(users);

      await ctx.approve();

      expectRefused(ctx, noOrgAccess("Ada Lovelace"));
    });

    it("refuses a machine identity requester deactivated in the organization", async () => {
      const ctx = c.build();
      ctx.orgDAL.findActorsWithActiveOrgAccess.mockResolvedValue({ userIds: new Set(), identityIds: new Set() });

      await ctx.approve({
        requesterId: null,
        requesterEmail: "",
        requesterName: "deploy-bot",
        machineIdentityId: "identity-1"
      });

      expectRefused(
        ctx,
        `'deploy-bot' no longer has access to the organization, so the approved ${c.noun} didn't run. Someone who can still request it has to request it again.`
      );
    });

    it("refuses, rather than acting unchecked, when the requester's org access can't be read", async () => {
      const ctx = c.build();
      ctx.orgDAL.findMembership.mockRejectedValue(new Error("connection terminated"));

      await ctx.approve();

      expectRefused(
        ctx,
        `Infisical couldn't check that 'Ada Lovelace' can still request this ${c.noun}, so the approved ${c.noun} didn't run. Request it again.`
      );
    });

    it("keeps the refusal when the certificate's state can't be read to see whether the action was done", async () => {
      const ctx = c.build();
      ctx.applicationPermissionService.getApplicationPermission.mockResolvedValue(
        Permission.fromRules({ rules: [{ action: ["read", "list"], subject: "certificates" }] })
      );
      ctx.failCertificateRead();

      await ctx.approve();

      expectRefused(ctx, noLongerAllowed("Ada Lovelace"));
    });

    it("refuses a sub-organization user deactivated in its root organization", async () => {
      const ctx = c.build();
      ctx.orgDAL.findById.mockResolvedValue({ id: "org-1", rootOrgId: "root-1" });
      ctx.orgDAL.findActorsWithActiveOrgAccess.mockImplementation(
        async ({ orgId, userIds }: { orgId: string; userIds: string[] }) => ({
          userIds: new Set(orgId === "root-1" ? [] : userIds),
          identityIds: new Set()
        })
      );

      await ctx.approve();

      expectRefused(ctx, noOrgAccess("Ada Lovelace"));
    });

    it("checks a sub-organization's machine identity only in its own organization", async () => {
      const ctx = c.build();
      ctx.orgDAL.findById.mockResolvedValue({ id: "org-1", rootOrgId: "root-1" });

      await ctx.approve({ requesterId: null, requesterEmail: "", machineIdentityId: "identity-1" });

      expect(ctx.acted()).toBe(true);
      expect(ctx.orgDAL.findActorsWithActiveOrgAccess).toHaveBeenCalledTimes(1);
      expect(ctx.orgDAL.findActorsWithActiveOrgAccess).toHaveBeenCalledWith(
        { orgId: "org-1", userIds: [], identityIds: ["identity-1"] },
        primaryDb
      );
    });

    it("reads a user requester's organization access from the primary, in the organization and its root", async () => {
      const ctx = c.build();
      ctx.orgDAL.findById.mockResolvedValue({ id: "org-1", rootOrgId: "root-1" });

      await ctx.approve();

      expect(ctx.acted()).toBe(true);
      expect(ctx.orgDAL.findMembership).toHaveBeenCalledTimes(1);
      expect(ctx.orgDAL.findMembership).toHaveBeenCalledWith(expect.anything(), { tx: primaryDb });
      expect(ctx.orgDAL.findActorsWithActiveOrgAccess).toHaveBeenCalledTimes(1);
      expect(ctx.orgDAL.findActorsWithActiveOrgAccess).toHaveBeenCalledWith(
        { orgId: "root-1", userIds: ["user-1"], identityIds: [] },
        primaryDb
      );
    });

    it("reads a group-only requester's organization access from the primary", async () => {
      const ctx = c.build();
      ctx.orgDAL.findMembership.mockResolvedValue([]);
      ctx.userDAL.find.mockResolvedValue([{ id: "user-1", isAccepted: true }]);

      await ctx.approve();

      expect(ctx.userDAL.find).toHaveBeenCalledWith(expect.anything(), { tx: primaryDb });
      expect(ctx.orgDAL.findActorsWithActiveOrgAccess).toHaveBeenCalledWith(
        { orgId: "org-1", userIds: ["user-1"], identityIds: [] },
        primaryDb
      );
    });

    it("records nothing for a refused requester when the action was already done", async () => {
      const ctx = c.build();
      ctx.applicationPermissionService.getApplicationPermission.mockResolvedValue(
        Permission.fromRules({ rules: [{ action: ["read", "list"], subject: "certificates" }] })
      );
      ctx.markAlreadyDone();

      await ctx.approve();

      expect(ctx.auditEvents()).toEqual([]);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });

    it("refuses when the requester's permission can't be read, rather than acting unchecked", async () => {
      const ctx = c.build();
      ctx.applicationPermissionService.getApplicationPermission.mockRejectedValue(new Error("connection terminated"));

      await ctx.approve();

      expectRefused(
        ctx,
        `Infisical couldn't check that 'Ada Lovelace' can still request this ${c.noun}, so the approved ${c.noun} didn't run. Request it again.`
      );
    });
  });
};

describe("certificate deletion behind an approval policy", () => {
  const applicationCertificate = {
    ...liveCertificate,
    applicationId: "app-1",
    profileId: "profile-1",
    altNames: "www.example.com"
  };

  const deletionPolicy = {
    id: "policy-1",
    name: "prod-deletions",
    maxRequestTtl: null,
    steps: [{ requiredApprovals: 1, approvers: [{ type: ApproverType.User, id: "user-2" }], approverCount: 1 }]
  };

  const deletionRequestData = {
    certificateId: "cert-1",
    serialNumber: applicationCertificate.serialNumber,
    commonName: applicationCertificate.commonName,
    friendlyName: applicationCertificate.friendlyName,
    altNames: applicationCertificate.altNames,
    profileId: "profile-1",
    profileName: "web-servers",
    applicationId: "app-1"
  };

  const notifiedDeletion = { id: "approval-request-1", type: ApprovalPolicyType.CertDeletion };
  const approvedDeletion = {
    id: "approval-request-1",
    type: ApprovalPolicyType.CertDeletion,
    projectId: "project-1",
    organizationId: "org-1",
    requesterId: "user-1",
    requesterName: "Ada Lovelace",
    requesterEmail: "requester@example.com",
    machineIdentityId: null,
    policyId: "policy-1",
    requestData: { version: "1", requestData: deletionRequestData }
  } as unknown as TApprovalRequestView;

  type TAuditLog = { event: { type: EventType; metadata: Record<string, unknown> } };

  const buildDeletionService = ({
    applicationPermissions = [{ action: "manage", subject: "all" }] as { action: string | string[]; subject: string }[]
  } = {}) => {
    let stored: Record<string, unknown> = { ...applicationCertificate };
    const certificateDAL = {
      findById: vi.fn().mockImplementation(async () => stored),
      findBySerialNumberInOrg: vi.fn().mockImplementation(async () => stored),
      findByIdForUpdate: vi.fn().mockImplementation(async () => stored),
      lockSerialNumber: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockImplementation(async (_filter: unknown, data: Record<string, unknown>) => {
        stored = { ...stored, ...data };
        return [stored];
      }),
      transaction: vi.fn().mockImplementation(async (run: (trx: Knex) => Promise<unknown>) => run(tx)),
      findPendingDeletionApprovalRequest: vi.fn().mockResolvedValue(undefined),
      findPendingRevocationApprovalRequest: vi.fn().mockResolvedValue(undefined),
      primaryNode: vi.fn().mockReturnValue(primaryDb)
    };
    const auditLogService = { createAuditLog: vi.fn().mockResolvedValue(undefined) };
    const notifyApprovers = vi.fn().mockResolvedValue(undefined);
    const approvalPolicyService = { matchPolicy: vi.fn().mockResolvedValue(deletionPolicy) };
    const approvalRequestService = {
      createRequestFromPolicy: vi.fn().mockResolvedValue({
        request: { id: "approval-request-1", requesterName: "Ada Lovelace", requesterEmail: "ada@example.com" },
        notifyApprovers
      }),
      within: vi.fn()
    };
    approvalRequestService.within.mockReturnValue(approvalRequestService);
    const certificateActionRequestChecks = {
      findUndecidableRequestIds: vi.fn().mockResolvedValue(new Set<string>())
    };
    const lifecycleTx = {
      lockRequest: vi.fn().mockImplementation(async () => ({
        projectId: "project-1",
        type: ApprovalPolicyType.CertDeletion,
        requesterName: "Grace Hopper",
        requesterEmail: "grace@example.com",
        requestData: { version: "1", requestData: deletionRequestData },
        status: ApprovalRequestStatus.Pending,
        ...((await certificateDAL.findPendingDeletionApprovalRequest.mock.results.at(-1)?.value) as object)
      })),
      closePendingRequest: vi.fn().mockResolvedValue(true)
    };
    const approvalLifecycleService = {
      notifyApprovedActionFailed: vi.fn().mockResolvedValue(undefined),
      within: vi.fn().mockReturnValue(lifecycleTx)
    };
    const signerDAL = { findOne: vi.fn().mockResolvedValue(undefined) };
    const approvalReads = {
      findPolicy: vi.fn().mockResolvedValue({ id: "policy-1", name: "certificate-deletions" })
    };
    const certificateProfileDAL = { findById: vi.fn().mockResolvedValue({ id: "profile-1", slug: "web-servers" }) };
    const pkiApplicationDAL = { findById: vi.fn().mockResolvedValue({ id: "app-1", name: "web" }) };
    const usageMeteringService = { emit: vi.fn() };
    const telemetryService = { sendPostHogEvents: vi.fn().mockResolvedValue(undefined) };
    const certificateSyncDAL = { find: vi.fn().mockResolvedValue([]) };
    const pkiSyncDAL = { find: vi.fn().mockResolvedValue([]) };
    const pkiSyncQueue = { queuePkiSyncSyncCertificatesById: vi.fn().mockResolvedValue(undefined) };

    const orgDAL = {
      findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null }),
      findMembership: vi
        .fn()
        .mockImplementation(async ({ $in }: { $in: { actorUserId: string[] } }) =>
          $in.actorUserId.map((actorUserId) => ({ actorUserId, isActive: true, status: "accepted" }))
        ),
      findActorsWithActiveOrgAccess: vi
        .fn()
        .mockImplementation(async ({ userIds, identityIds }: { userIds: string[]; identityIds: string[] }) => ({
          userIds: new Set(userIds),
          identityIds: new Set(identityIds)
        }))
    };
    const machineIdentityService = { findById: vi.fn().mockResolvedValue(deployBot()) };
    const actorContextService = {
      forPrincipal: vi.fn().mockImplementation(async ({ principal, orgId }: { principal: unknown; orgId: string }) => ({
        principal,
        org: { id: orgId }
      }))
    };
    const userDAL = {
      findById: vi.fn().mockResolvedValue({ firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" }),
      find: vi.fn().mockResolvedValue([])
    };
    const applicationPermissionService = {
      getApplicationPermission: vi.fn().mockResolvedValue(Permission.fromRules({ rules: applicationPermissions }))
    };
    const deps = {
      certificateDAL,
      certificateBodyDAL: { delete: vi.fn().mockResolvedValue([]) },
      certificateSecretDAL: { delete: vi.fn().mockResolvedValue([]) },
      certificateRequestDAL: { update: vi.fn().mockResolvedValue([]) },
      pkiCollectionItemDAL: { delete: vi.fn().mockResolvedValue([]) },
      certificateSyncDAL,
      certificateProfileDAL,
      auditLogService,
      approvalPolicyService,
      approvalRequestService,
      certificateActionRequestChecks,
      approvalLifecycleService,
      approvalReads,
      signerDAL,
      pkiApplicationDAL,
      pkiSyncDAL,
      pkiSyncQueue,
      resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]) },
      userDAL,
      machineIdentityService,
      actorContextService,
      orgDAL,
      usageMeteringService,
      telemetryService,
      projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
      applicationPermissionService
    } as unknown as TDeps;

    return {
      service: certificateServiceFactory(deps),
      userDAL,
      machineIdentityService,
      actorContextService,
      orgDAL,
      applicationPermissionService,
      certificateDAL,
      certificateProfileDAL,
      approvalPolicyService,
      approvalRequestService,
      certificateActionRequestChecks,
      approvalLifecycleService,
      approvalReads,
      lifecycleTx,
      auditLogService,
      signerDAL,
      pkiApplicationDAL,
      usageMeteringService,
      telemetryService,
      notifyApprovers,
      certificateSyncDAL,
      pkiSyncDAL,
      pkiSyncQueue,
      storedCertificate: () => stored,
      auditEvents: () => auditLogService.createAuditLog.mock.calls.map(([log]) => (log as TAuditLog).event)
    };
  };

  const deleteRequest = { id: "cert-1", ...actor };

  describe("deleteCert", () => {
    it("refuses to delete directly when a signer took the certificate after it was read", async () => {
      const ctx = buildDeletionService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.signerDAL.findOne.mockImplementation(async (_filter: unknown, db?: unknown) =>
        db === tx ? { id: "signer-1" } : undefined
      );

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow(
        "Cannot delete certificate because it is currently in use by a code signing signer"
      );
      expect(ctx.storedCertificate().deletedAt).toBeNull();
    });

    it("refuses to delete directly when the certificate was deleted after it was read", async () => {
      const ctx = buildDeletionService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue(undefined);

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow("Certificate 'web' was already deleted.");
      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
    });

    it.each([
      ["opening an approval request", true],
      ["deleting the certificate directly", false]
    ])("reads the Application name before %s, so a failed read leaves nothing written", async (_label, covered) => {
      const ctx = buildDeletionService();
      if (!covered) ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.pkiApplicationDAL.findById.mockRejectedValue(new Error("connection terminated"));

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow("connection terminated");

      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(ctx.certificateDAL.lockSerialNumber).not.toHaveBeenCalled();
      expect(ctx.storedCertificate().deletedAt).toBeNull();
    });

    it.each([
      ["opens an approval request", true, CertificateDeletionStatus.PendingApproval],
      ["deletes the certificate directly", false, CertificateDeletionStatus.Deleted]
    ])("returns the Application's name when it %s", async (_label, covered, status) => {
      const ctx = buildDeletionService();
      if (!covered) ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);

      const result = await ctx.service.deleteCert(deleteRequest);

      expect(result).toMatchObject({ status, applicationName: "web" });
    });

    it("opens an approval request naming the certificate instead of deleting it", async () => {
      const ctx = buildDeletionService();

      const result = await ctx.service.deleteCert(deleteRequest);

      expect(result).toMatchObject({
        status: CertificateDeletionStatus.PendingApproval,
        approvalRequestId: "approval-request-1",
        requesterName: "Ada Lovelace",
        requesterEmail: "ada@example.com",
        approvalPolicyId: "policy-1",
        approvalPolicyName: "prod-deletions",
        applicationName: "web"
      });
      expect(ctx.approvalPolicyService.matchPolicy).toHaveBeenCalledWith(ApprovalPolicyType.CertDeletion, "project-1", {
        profileName: "web-servers",
        applicationId: "app-1"
      });
      expect(ctx.approvalRequestService.createRequestFromPolicy).toHaveBeenCalledWith(
        expect.objectContaining({ requestData: deletionRequestData, deferApproverNotification: true })
      );
      expect(ctx.approvalRequestService.within).toHaveBeenCalledWith(tx);
      expect(ctx.notifyApprovers).toHaveBeenCalledTimes(1);
      expect(ctx.storedCertificate().deletedAt).toBeNull();
      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
    });

    it("reads the certificate, its profile, and any signer from the primary to decide whether approval is needed", async () => {
      const ctx = buildDeletionService();

      await ctx.service.deleteCert(deleteRequest);

      expect(ctx.certificateDAL.findById).toHaveBeenCalledWith("cert-1", primaryDb);
      expect(ctx.certificateProfileDAL.findById).toHaveBeenCalledWith("profile-1", primaryDb);
      expect(ctx.signerDAL.findOne).toHaveBeenCalledWith({ certificateId: "cert-1" }, primaryDb);
    });

    it("finds the certificate by serial number on the primary for the deprecated route", async () => {
      const ctx = buildDeletionService();

      const result = await ctx.service.deleteCert({ serialNumber: "0a1b", ...actor });

      expect(ctx.certificateDAL.findBySerialNumberInOrg).toHaveBeenCalledWith(
        { orgId: actor.actor.org.id, serialNumber: "0a1b" },
        primaryDb
      );
      expect(result.status).toBe(CertificateDeletionStatus.PendingApproval);
    });

    it("deletes right away when no policy covers the certificate", async () => {
      const ctx = buildDeletionService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);

      const result = await ctx.service.deleteCert(deleteRequest);

      expect(result.status).toBe(CertificateDeletionStatus.Deleted);
      expect(ctx.storedCertificate().deletedAt).toBeInstanceOf(Date);
      expect(ctx.storedCertificate()).toMatchObject({
        deletedByActorType: ActorType.USER,
        deletedByActorId: "user-1",
        deletedByActorName: "Ada Lovelace",
        deletedVia: CertificateChangeVia.Ui
      });
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("deletes right away a certificate with no profile, without looking for a policy", async () => {
      const ctx = buildDeletionService();
      const noProfile = { ...applicationCertificate, profileId: null };
      ctx.certificateDAL.findById.mockResolvedValue(noProfile);
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue(noProfile);

      const result = await ctx.service.deleteCert(deleteRequest);

      expect(result.status).toBe(CertificateDeletionStatus.Deleted);
      expect(ctx.approvalPolicyService.matchPolicy).not.toHaveBeenCalled();
    });

    it("refuses to delete directly when the certificate's profile changed before the lock", async () => {
      const ctx = buildDeletionService();
      ctx.certificateDAL.findById.mockResolvedValue({ ...applicationCertificate, profileId: null });

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow(
        "The profile of certificate 'web' changed while it was being deleted, so it wasn't deleted. Delete it again."
      );

      expect(ctx.storedCertificate().deletedAt).toBeNull();
    });

    it("refuses to delete directly when the certificate's Application was deleted before the lock", async () => {
      const ctx = buildDeletionService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue({ ...applicationCertificate, applicationId: null });

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow(
        "The Application of certificate 'web' changed while it was being deleted, so it wasn't deleted. Delete it again."
      );

      expect(ctx.storedCertificate().deletedAt).toBeNull();
    });

    it("refuses a certificate that's already deleted before looking for a policy", async () => {
      const ctx = buildDeletionService();
      ctx.certificateDAL.findById.mockResolvedValue({ ...applicationCertificate, deletedAt });

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow(
        "Certificate 'web' was already deleted on 2026-10-21T12:00:00.000Z."
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("refuses a certificate a code signing signer uses before opening a request", async () => {
      const ctx = buildDeletionService();
      ctx.signerDAL.findOne.mockImplementation(async (_filter: unknown, db?: unknown) =>
        db === primaryDb ? { id: "signer-1" } : undefined
      );

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow(
        "Cannot delete certificate because it is currently in use by a code signing signer"
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("refuses to open a request when another delete committed after the certificate was read", async () => {
      const ctx = buildDeletionService();
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue({ ...applicationCertificate, deletedAt });

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow(
        "Certificate 'web' was already deleted on 2026-10-21T12:00:00.000Z."
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("refuses to open a request when a signer took the certificate after it was read", async () => {
      const ctx = buildDeletionService();
      ctx.signerDAL.findOne.mockImplementation(async (_filter: unknown, db?: unknown) =>
        db === tx ? { id: "signer-1" } : undefined
      );

      await expect(ctx.service.deleteCert(deleteRequest)).rejects.toThrow(
        "Cannot delete certificate because it is currently in use by a code signing signer"
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("cancels a pending request its approvers can no longer approve, records why, and opens a new one", async () => {
      const ctx = buildDeletionService();
      ctx.certificateDAL.findPendingDeletionApprovalRequest.mockResolvedValue({
        id: "approval-request-0",
        expiresAt: null
      });
      ctx.certificateActionRequestChecks.findUndecidableRequestIds.mockResolvedValue(new Set(["approval-request-0"]));

      const result = await ctx.service.deleteCert(deleteRequest);

      expect(ctx.lifecycleTx.closePendingRequest).toHaveBeenCalledWith(
        "approval-request-0",
        ApprovalRequestStatus.Cancelled
      );
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.APPROVAL_REQUEST_CANCEL,
          metadata: expect.objectContaining({
            policyType: ApprovalPolicyType.CertDeletion,
            approvalRequestId: "approval-request-0",
            reason: "The request's approvers can no longer approve it, so a new deletion request replaced it.",
            certificateId: "cert-1"
          }) as unknown
        })
      ]);
      expect(result.status).toBe(CertificateDeletionStatus.PendingApproval);
    });
  });

  describeCertificateActionRequestRules({
    label: "Deletion",
    noun: "deletion",
    verb: "delete",
    policyName: deletionPolicy.name,
    requestAction: "request-deletion",
    actPermissions: [{ action: "delete", subject: "certificates" }],
    cannotActPermissions: [{ action: ["read", "list", "request-revocation"], subject: "certificates" }],
    pendingStatus: CertificateDeletionStatus.PendingApproval,
    actedStatus: CertificateDeletionStatus.Deleted,
    build: (opts) => {
      const ctx = buildDeletionService(opts);
      return {
        ...ctx,
        act: () => ctx.service.deleteCert(deleteRequest),
        findPending: ctx.certificateDAL.findPendingDeletionApprovalRequest,
        otherFindPending: ctx.certificateDAL.findPendingRevocationApprovalRequest,
        untouched: () => !ctx.storedCertificate().deletedAt
      };
    }
  });

  describeApprovedCertificateActionRequesterChecks({
    noun: "deletion",
    requestAction: "request-deletion",
    failedEvent: EventType.CERT_DELETION_FAILED,
    build: () => {
      const ctx = buildDeletionService();
      return {
        ...ctx,
        approve: (requester = {}) =>
          ctx.service.deleteApprovedCertificate({
            ...approvedDeletion,
            ...requester
          } as unknown as TApprovalRequestView),
        acted: () => Boolean(ctx.storedCertificate().deletedAt),
        markAlreadyDone: () =>
          ctx.certificateDAL.findById.mockResolvedValue({ ...ctx.storedCertificate(), deletedAt: new Date() }),
        failCertificateRead: () => ctx.certificateDAL.findById.mockRejectedValue(new Error("connection terminated"))
      };
    }
  });

  it("records nothing for a refused requester when the certificate no longer exists", async () => {
    const ctx = buildDeletionService();
    ctx.applicationPermissionService.getApplicationPermission.mockResolvedValue(
      Permission.fromRules({ rules: [{ action: ["read", "list"], subject: "certificates" }] })
    );
    ctx.certificateDAL.findById.mockResolvedValue(undefined);

    await ctx.service.deleteApprovedCertificate(approvedDeletion);

    expect(ctx.auditEvents()).toEqual([]);
    expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
  });

  describe("deleteApprovedCertificate", () => {
    it("removes the deleted certificate from the PKI syncs that held it", async () => {
      const ctx = buildDeletionService();
      ctx.certificateSyncDAL.find.mockResolvedValue([{ pkiSyncId: "sync-1" }]);
      ctx.pkiSyncDAL.find.mockResolvedValue([
        { id: "sync-1", name: "edge-proxies", isAutoSyncEnabled: true, syncOptions: { canRemoveCertificates: true } }
      ]);

      await ctx.service.deleteApprovedCertificate(approvedDeletion);

      expect(ctx.pkiSyncQueue.queuePkiSyncSyncCertificatesById).toHaveBeenCalledWith({ syncId: "sync-1" });
      expect(ctx.auditEvents()).toContainEqual(
        expect.objectContaining({
          type: EventType.PKI_SYNC_UNLINK_CERTIFICATES,
          metadata: expect.objectContaining({ pkiSyncId: "sync-1", removedFromDestination: true }) as unknown
        })
      );
    });

    it("deletes the certificate as the requester and records the approval that allowed it", async () => {
      const ctx = buildDeletionService();

      await ctx.service.deleteApprovedCertificate(approvedDeletion);

      expect(ctx.certificateDAL.lockSerialNumber).toHaveBeenCalledWith(deletionRequestData.serialNumber, tx);
      expect(ctx.certificateDAL.lockSerialNumber.mock.invocationCallOrder[0]).toBeLessThan(
        ctx.certificateDAL.findByIdForUpdate.mock.invocationCallOrder[0]
      );
      expect(ctx.certificateDAL.findByIdForUpdate).toHaveBeenCalledWith("cert-1", tx);
      expect(ctx.storedCertificate()).toMatchObject({
        deletedByActorType: ActorType.USER,
        deletedByActorId: "user-1",
        deletedByActorName: "Ada Lovelace",
        deletedVia: CertificateChangeVia.ApprovalRequest
      });
      expect(ctx.storedCertificate().deletedAt).toBeInstanceOf(Date);
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.DELETE_CERT,
          metadata: expect.objectContaining({
            certId: "cert-1",
            cn: applicationCertificate.commonName,
            friendlyName: applicationCertificate.friendlyName,
            statusAtDeletion: CertStatus.ACTIVE,
            applicationId: "app-1",
            applicationName: "web",
            approvalRequestId: "approval-request-1",
            approvalPolicyName: "certificate-deletions",
            requesterName: "Ada Lovelace",
            requesterEmail: "requester@example.com"
          }) as unknown
        })
      ]);
      expect(ctx.auditLogService.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ actor: { type: ActorType.PLATFORM, metadata: {} } })
      );
      expect(ctx.usageMeteringService.emit).toHaveBeenCalledWith("org-1", expect.anything());
      expect(ctx.telemetryService.sendPostHogEvents).toHaveBeenCalledTimes(1);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });

    it("still records the approved deletion when its policy can't be read", async () => {
      const ctx = buildDeletionService();
      ctx.approvalReads.findPolicy.mockRejectedValue(new Error("connection terminated"));

      await ctx.service.deleteApprovedCertificate(approvedDeletion);

      const [event] = ctx.auditEvents();
      expect(event).toMatchObject({
        type: EventType.DELETE_CERT,
        metadata: { approvalRequestId: "approval-request-1", requesterName: "Ada Lovelace" }
      });
      expect(JSON.parse(JSON.stringify(event.metadata))).not.toHaveProperty("approvalPolicyName");
    });

    it.each([
      [
        "a machine identity",
        { requesterId: null, requesterEmail: "", machineIdentityId: "identity-1" },
        {
          deletedByActorType: ActorType.IDENTITY,
          deletedByActorId: "identity-1",
          deletedByActorName: "deploy-bot",
          deletedVia: CertificateChangeVia.ApprovalRequest
        }
      ]
    ])("records %s requester as the one who deleted the certificate", async (_label, requester, deletedBy) => {
      const ctx = buildDeletionService();

      await ctx.service.deleteApprovedCertificate({
        ...approvedDeletion,
        ...requester
      } as unknown as TApprovalRequestView);

      expect(ctx.storedCertificate()).toMatchObject(deletedBy);
    });

    it.each([
      ["was deleted meanwhile", { ...applicationCertificate, deletedAt }],
      ["no longer exists", undefined]
    ])("deletes nothing and records nothing when the certificate %s", async (_label, locked) => {
      const ctx = buildDeletionService();
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue(locked);

      await expect(ctx.service.deleteApprovedCertificate(approvedDeletion)).resolves.toBeUndefined();

      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
      expect(ctx.auditLogService.createAuditLog).not.toHaveBeenCalled();
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });

    it.each([
      [
        "left its profile, which was detached and deleted while the request waited",
        { profileId: null },
        "Certificate 'web' is no longer in profile 'web-servers', which this request was made for, so it wasn't deleted. Delete it again to apply the rules that cover it now."
      ],
      [
        "left its Application, deleted while the approval ran",
        { applicationId: null },
        "Certificate 'web' is no longer in this request's Application, so it wasn't deleted. Delete it again to apply the rules that cover it now."
      ]
    ])("fails, and says why, once the certificate %s", async (_label, moved, reason) => {
      const ctx = buildDeletionService();
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue({ ...applicationCertificate, ...moved });

      await ctx.service.deleteApprovedCertificate(approvedDeletion);

      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(notifiedDeletion, reason);
    });

    it("fails, and says why, once a code signing signer uses the certificate", async () => {
      const ctx = buildDeletionService();
      ctx.signerDAL.findOne.mockImplementation(async (_filter: unknown, db?: unknown) =>
        db === tx ? { id: "signer-1" } : undefined
      );
      const reason =
        "Certificate 'web' is now used by a code signing signer, so it wasn't deleted. Remove it from the signer, then delete it again.";

      await ctx.service.deleteApprovedCertificate(approvedDeletion);

      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.CERT_DELETION_FAILED,
          metadata: expect.objectContaining({
            certId: "cert-1",
            approvalRequestId: "approval-request-1",
            approvalPolicyName: "certificate-deletions",
            error: reason
          }) as unknown
        })
      ]);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(notifiedDeletion, reason);
    });

    it("identifies the certificate from the request in the failure event when it can't be read", async () => {
      const ctx = buildDeletionService();
      ctx.certificateDAL.findByIdForUpdate.mockRejectedValue(new Error("connection terminated"));

      await expect(ctx.service.deleteApprovedCertificate(approvedDeletion)).resolves.toBeUndefined();

      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.CERT_DELETION_FAILED,
          metadata: expect.objectContaining({
            certId: "cert-1",
            cn: applicationCertificate.commonName,
            friendlyName: applicationCertificate.friendlyName,
            serialNumber: applicationCertificate.serialNumber,
            applicationId: "app-1",
            applicationName: "web",
            requesterName: "Ada Lovelace",
            error:
              "An unexpected error stopped the deletion, so the certificate wasn't deleted. Delete it again to retry."
          }) as unknown
        })
      ]);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedDeletion,
        "An unexpected error stopped the deletion, so the certificate wasn't deleted. Delete it again to retry."
      );
    });

    it("still notifies, and doesn't throw, when the failure's audit event can't be written", async () => {
      const ctx = buildDeletionService();
      ctx.certificateDAL.findByIdForUpdate.mockRejectedValue(new Error("connection terminated"));
      ctx.auditLogService.createAuditLog.mockRejectedValue(new Error("audit log unavailable"));

      await expect(ctx.service.deleteApprovedCertificate(approvedDeletion)).resolves.toBeUndefined();

      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledTimes(1);
    });

    it("doesn't throw when recording a completed deletion fails", async () => {
      const ctx = buildDeletionService();
      ctx.auditLogService.createAuditLog.mockRejectedValue(new Error("audit log unavailable"));

      await expect(ctx.service.deleteApprovedCertificate(approvedDeletion)).resolves.toBeUndefined();

      expect(ctx.storedCertificate().deletedAt).toBeInstanceOf(Date);
    });
  });
});

describe("certificateService.importCert with a CSR", () => {
  const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const CUSTOM_EKU_OID = "1.3.6.1.4.1.99999.1";

  const buildImportMaterial = async (csrExtensions: x509.Extension[] = []) => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const [certificate, csr] = await Promise.all([
      x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "0a1b2c",
        name: "CN=web.example.com",
        notBefore: new Date("2026-01-01"),
        notAfter: new Date("2026-04-01"),
        keys,
        signingAlgorithm: ALG
      }),
      x509.Pkcs10CertificateRequestGenerator.create({
        name: "CN=web.example.com",
        keys,
        signingAlgorithm: ALG,
        extensions: csrExtensions
      })
    ]);
    return { certificatePem: certificate.toString("pem"), csr: csr.toString("pem") };
  };

  const buildImportService = () => {
    const certificateDAL = {
      transaction: vi.fn(),
      find: vi.fn().mockResolvedValue([]),
      findSameCertificateRecords: vi.fn().mockResolvedValue([]),
      primaryNode: vi.fn().mockReturnValue(undefined)
    };
    const certificatePolicyService = { validateCertificateRequest: vi.fn() };
    const deps = {
      certificateDAL,
      certificatePolicyService,
      certificateProfileDAL: {
        findByIdWithConfigs: vi.fn().mockResolvedValue({
          id: "profile-1",
          projectId: "project-1",
          slug: "web-servers",
          caId: "ca-1",
          issuerType: IssuerType.CA,
          certificatePolicyId: "policy-1",
          apiConfig: null,
          certificateAuthority: { externalType: null, name: "my-root-ca" }
        })
      },
      projectPermissionService: {
        getProjectPermission: vi
          .fn()
          .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }))
      }
    } as unknown as TDeps;

    return { service: certificateServiceFactory(deps), certificateDAL, certificatePolicyService };
  };

  it("refuses a CSR the profile's policy would refuse at renewal, before storing anything", async () => {
    const { service, certificateDAL, certificatePolicyService } = buildImportService();
    certificatePolicyService.validateCertificateRequest.mockResolvedValue({
      isValid: false,
      errors: ["common name web.example.com is not allowed"],
      warnings: []
    });
    const { certificatePem, csr } = await buildImportMaterial();

    await expect(
      service.importCert({ ...actor, projectId: "project-1", profileId: "profile-1", certificatePem, csr })
    ).rejects.toThrow(/does not satisfy the policy of certificate profile 'web-servers'/);
    expect(certificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
      "policy-1",
      expect.objectContaining({ commonName: "web.example.com", validity: { ttl: "90d" } }),
      expect.objectContaining({
        encodedNames: {
          subjectAttributes: [{ type: CertSubjectAttributeType.COMMON_NAME, value: "web.example.com" }],
          subjectAlternativeNames: []
        }
      })
    );
    expect(certificateDAL.transaction).not.toHaveBeenCalled();
  });

  it("checks a CSR SAN under the type it encodes as well as the type inferred from its value", async () => {
    const { service, certificateDAL, certificatePolicyService } = buildImportService();
    certificatePolicyService.validateCertificateRequest.mockResolvedValue({
      isValid: false,
      errors: ["stop after the check"],
      warnings: []
    });
    const { certificatePem, csr } = await buildImportMaterial([
      new x509.SubjectAlternativeNameExtension([{ type: "email", value: "web.example.com" }])
    ]);

    await expect(
      service.importCert({ ...actor, projectId: "project-1", profileId: "profile-1", certificatePem, csr })
    ).rejects.toThrow(/does not satisfy the policy/);
    expect(certificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
      "policy-1",
      expect.anything(),
      expect.objectContaining({
        encodedNames: expect.objectContaining({
          subjectAlternativeNames: [
            { type: CertSubjectAlternativeNameType.EMAIL, value: "web.example.com" },
            { type: CertSubjectAlternativeNameType.DNS_NAME, value: "web.example.com" }
          ]
        }) as unknown
      })
    );
    expect(certificateDAL.transaction).not.toHaveBeenCalled();
  });

  it("checks the CSR with the algorithm the CA signed the certificate with and the certificate's usages", async () => {
    const { service, certificatePolicyService } = buildImportService();
    certificatePolicyService.validateCertificateRequest.mockResolvedValue({
      isValid: false,
      errors: ["stop after the check"],
      warnings: []
    });
    const RSA_ALG = {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      publicExponent: new Uint8Array([1, 0, 1]),
      modulusLength: 2048
    };
    const [caKeys, leafKeys] = await Promise.all([
      crypto.subtle.generateKey(RSA_ALG, true, ["sign", "verify"]),
      crypto.subtle.generateKey(ALG, true, ["sign", "verify"])
    ]);
    const [certificate, csr] = await Promise.all([
      x509.X509CertificateGenerator.create({
        serialNumber: "0a1b2d",
        subject: "CN=web.example.com",
        issuer: "CN=rsa-root",
        notBefore: new Date("2026-01-01"),
        notAfter: new Date("2026-04-01"),
        publicKey: leafKeys.publicKey,
        signingKey: caKeys.privateKey,
        signingAlgorithm: RSA_ALG,
        extensions: [
          new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature),
          new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth])
        ]
      }),
      x509.Pkcs10CertificateRequestGenerator.create({
        name: "CN=web.example.com",
        keys: leafKeys,
        signingAlgorithm: ALG
      })
    ]);

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        profileId: "profile-1",
        certificatePem: certificate.toString("pem"),
        csr: csr.toString("pem")
      })
    ).rejects.toThrow(/does not satisfy the policy/);
    expect(certificatePolicyService.validateCertificateRequest).toHaveBeenCalledWith(
      "policy-1",
      expect.objectContaining({
        keyAlgorithm: "EC_prime256v1",
        signatureAlgorithm: "RSA-SHA256",
        keyUsages: ["digital_signature"],
        extendedKeyUsages: ["server_auth"]
      }),
      expect.objectContaining({ encodedNames: expect.anything() as unknown })
    );
  });

  it("refuses a CSR with an extended key usage renewal can't carry, before storing anything", async () => {
    const { service, certificateDAL, certificatePolicyService } = buildImportService();
    const { certificatePem, csr } = await buildImportMaterial([new x509.ExtendedKeyUsageExtension([CUSTOM_EKU_OID])]);

    await expect(
      service.importCert({ ...actor, projectId: "project-1", profileId: "profile-1", certificatePem, csr })
    ).rejects.toThrow(`Unsupported extended key usage in CSR: ${CUSTOM_EKU_OID}`);
    expect(certificatePolicyService.validateCertificateRequest).not.toHaveBeenCalled();
    expect(certificateDAL.transaction).not.toHaveBeenCalled();
  });
});

describe("certificateService.importCert of a certificate deleted before", () => {
  const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const importTx = { node: "import-tx" } as unknown as Knex;
  const importPrimaryDb = { node: "import-primary" } as unknown as Knex;

  const buildPlainImportService = () => {
    const projectDAL = {
      findById: vi.fn().mockImplementation(async (id: string) => ({ id, orgId: "org-1" })),
      find: vi
        .fn()
        .mockImplementation(async ({ $in: { id: ids } }: { $in: { id: string[] } }) =>
          ids.map((id) => ({ id, orgId: id === "other-org-project" ? "org-2" : "org-1" }))
        )
    };
    const certificateDAL = {
      transaction: vi.fn().mockImplementation(async (run: (trx: Knex) => Promise<unknown>) => run(importTx)),
      lockSerialNumber: vi.fn().mockResolvedValue(undefined),
      find: vi.fn().mockResolvedValue([]),
      primaryNode: vi.fn().mockReturnValue(importPrimaryDb),
      create: vi.fn().mockImplementation(async (data: Record<string, unknown>) => ({ ...data, id: "cert-2" }))
    };
    const deps = {
      certificateDAL,
      certificateBodyDAL: { create: vi.fn().mockResolvedValue({}) },
      certificateSecretDAL: { create: vi.fn().mockResolvedValue({}) },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: {
        encryptWithKmsKey: vi.fn().mockResolvedValue(async ({ plainText }: { plainText: Buffer }) => ({
          cipherTextBlob: plainText
        }))
      },
      projectDAL,
      licenseService: { getPlan: vi.fn().mockResolvedValue({ isLimited: () => false }) },
      usageMeteringService: { emit: vi.fn() },
      projectPermissionService: {
        getProjectPermission: vi
          .fn()
          .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }))
      }
    } as unknown as TDeps;
    return { service: certificateServiceFactory(deps), certificateDAL, projectDAL };
  };

  const buildCertificatePem = async () => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "0a1b2c",
      name: "CN=web.example.com",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2026-04-01"),
      keys,
      signingAlgorithm: ALG
    });
    return certificate.toString("pem");
  };

  it("stores a new certificate when its earlier record was deleted without being revoked", async () => {
    const { service, certificateDAL } = buildPlainImportService();

    const result = await service.importCert({
      ...actor,
      projectId: "project-1",
      certificatePem: await buildCertificatePem()
    });

    expect(result.cert.id).toBe("cert-2");
    const revokedSerialFilter = {
      $in: { serialNumber: ["0a1b2c", "a1b2c", "a1b2c".padStart(40, "0")] },
      status: CertStatus.REVOKED
    };
    expect(certificateDAL.find.mock.calls).toEqual([
      [revokedSerialFilter, { tx: importPrimaryDb }],
      [revokedSerialFilter, { tx: importTx }],
      [
        { $in: revokedSerialFilter.$in, deletedAt: null },
        { limit: 1, tx: importTx }
      ]
    ]);
    expect(certificateDAL.lockSerialNumber).toHaveBeenCalledWith("0a1b2c", importTx);
    expect(certificateDAL.lockSerialNumber.mock.invocationCallOrder[0]).toBeLessThan(
      certificateDAL.find.mock.invocationCallOrder[1]
    );
  });

  it("refuses a revoked certificate before validating the chain it was sent with", async () => {
    const { service, certificateDAL } = buildPlainImportService();
    certificateDAL.find.mockResolvedValue([
      {
        id: "cert-0",
        projectId: "project-1",
        status: CertStatus.REVOKED,
        deletedAt: new Date("2026-10-01T00:00:00.000Z")
      }
    ]);

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        certificatePem: await buildCertificatePem(),
        chainPem: "not a certificate chain"
      })
    ).rejects.toThrow(
      new BadRequestError({
        message: "Certificate with serial number '0a1b2c' is revoked and can't be imported."
      })
    );
    expect(certificateDAL.create).not.toHaveBeenCalled();
  });

  it("refuses under the serial lock when the certificate is revoked while it is being imported", async () => {
    const { service, certificateDAL } = buildPlainImportService();
    certificateDAL.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "cert-0", projectId: "project-1", status: CertStatus.REVOKED, deletedAt: new Date() }
      ]);

    await expect(
      service.importCert({ ...actor, projectId: "project-1", certificatePem: await buildCertificatePem() })
    ).rejects.toThrow("is revoked and can't be imported.");
    expect(certificateDAL.create).not.toHaveBeenCalled();
  });

  it("refuses under the serial lock when a live record stores the serial with a leading zero byte", async () => {
    const { service, certificateDAL } = buildPlainImportService();
    certificateDAL.find.mockImplementation(async (filter: { deletedAt?: null }) =>
      "deletedAt" in filter ? [{ id: "cert-0", serialNumber: "000a1b2c", deletedAt: null }] : []
    );

    await expect(
      service.importCert({ ...actor, projectId: "project-1", certificatePem: await buildCertificatePem() })
    ).rejects.toThrow(new BadRequestError({ message: "A certificate with this serial number already exists" }));
    expect(certificateDAL.create).not.toHaveBeenCalled();
  });

  it("imports a different certificate that shares a revoked certificate's serial number", async () => {
    const { service, certificateDAL } = buildPlainImportService();
    certificateDAL.find.mockImplementation(async (filter: { deletedAt?: null }) =>
      "deletedAt" in filter
        ? []
        : [
            {
              id: "cert-0",
              projectId: "project-1",
              status: CertStatus.REVOKED,
              fingerprintSha256: "AA:BB",
              deletedAt: new Date("2026-10-01T00:00:00.000Z")
            }
          ]
    );

    const result = await service.importCert({
      ...actor,
      projectId: "project-1",
      certificatePem: await buildCertificatePem()
    });

    expect(result.cert.id).toBe("cert-2");
  });

  it("imports a certificate whose serial was revoked only in another organization", async () => {
    const { service, certificateDAL, projectDAL } = buildPlainImportService();
    certificateDAL.find.mockImplementation(async (filter: { deletedAt?: null }) =>
      "deletedAt" in filter
        ? []
        : [
            {
              id: "cert-0",
              projectId: "other-org-project",
              status: CertStatus.REVOKED,
              deletedAt: new Date("2026-10-01T00:00:00.000Z")
            }
          ]
    );

    const result = await service.importCert({
      ...actor,
      projectId: "project-1",
      certificatePem: await buildCertificatePem()
    });

    expect(result.cert.id).toBe("cert-2");
    expect(projectDAL.find).toHaveBeenCalledWith({ $in: { id: ["other-org-project"] } }, { tx: importPrimaryDb });
  });

  it("refuses a revoked certificate that was never deleted, as revoked", async () => {
    const { service, certificateDAL } = buildPlainImportService();
    certificateDAL.find.mockResolvedValue([
      { id: "cert-0", projectId: "project-1", status: CertStatus.REVOKED, deletedAt: null }
    ]);

    await expect(
      service.importCert({ ...actor, projectId: "project-1", certificatePem: await buildCertificatePem() })
    ).rejects.toThrow(
      new BadRequestError({
        message: "Certificate with serial number '0a1b2c' is revoked and can't be imported."
      })
    );
    expect(certificateDAL.create).not.toHaveBeenCalled();
  });
});

describe("certificateService.importCert of a deleted certificate into a profile on its CA", () => {
  const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const deletedOriginal = {
    id: "cert-0",
    projectId: "project-1",
    applicationId: "app-a",
    profileId: "profile-1",
    caId: "ca-1",
    commonName: "web.example.com",
    friendlyName: "web",
    serialNumber: "0a1b2c",
    status: CertStatus.ACTIVE,
    deletedAt: new Date("2026-10-01T00:00:00.000Z")
  };
  const originalPolicy = { id: "revocation-policy-1", name: "prod-revocations" };

  const buildReimportService = ({
    originalPermissions = [{ action: "manage", subject: "all" }] as { action: string | string[]; subject: string }[],
    isMemberOfOriginalApplication = true,
    policyByScope = {} as Record<string, typeof originalPolicy>,
    deletedRecords = [deletedOriginal] as Record<string, unknown>[],
    deletedRecordsUnderLock = undefined as Record<string, unknown>[] | undefined
  } = {}) => {
    const importTx = { node: "reimport-tx" } as unknown as Knex;
    const certificateDAL = {
      transaction: vi.fn().mockImplementation(async (run: (trx: Knex) => Promise<unknown>) => run(importTx)),
      primaryNode: vi.fn().mockReturnValue(undefined),
      lockSerialNumber: vi.fn().mockResolvedValue(undefined),
      find: vi.fn().mockResolvedValue([]),
      findSameCertificateRecords: vi
        .fn()
        .mockImplementation(async (_filter: unknown, trx: unknown) =>
          trx === importTx ? (deletedRecordsUnderLock ?? deletedRecords) : deletedRecords
        ),
      create: vi.fn().mockImplementation(async (data: Record<string, unknown>) => ({ ...data, id: "cert-2" }))
    };
    const certificatePolicyService = {
      validateCertificateRequest: vi.fn().mockResolvedValue({ isValid: false, errors: ["stop here"], warnings: [] })
    };
    const approvalPolicyService = {
      matchPolicy: vi
        .fn()
        .mockImplementation(
          async (
            _type: unknown,
            _projectId: string,
            { applicationId, profileName }: { applicationId: string; profileName: string }
          ) => policyByScope[`${applicationId}/${profileName}`] ?? null
        )
    };
    const deps = {
      certificateDAL,
      certificatePolicyService,
      approvalPolicyService,
      certificateProfileDAL: {
        findById: vi
          .fn()
          .mockImplementation(async (id: string) => ({ id, slug: id === "profile-1" ? "web-servers" : "old-servers" })),
        findByIdWithConfigs: vi.fn().mockResolvedValue({
          id: "profile-1",
          projectId: "project-1",
          slug: "web-servers",
          caId: "ca-1",
          issuerType: IssuerType.CA,
          certificatePolicyId: "policy-1",
          apiConfig: null,
          certificateAuthority: { externalType: null, name: "my-root-ca" }
        })
      },
      pkiApplicationDAL: {
        findById: vi.fn().mockImplementation(async (id: string) => ({ id, name: id, projectId: "project-1" }))
      },
      pkiApplicationProfileDAL: { findOneByApplicationAndProfile: vi.fn().mockResolvedValue({ id: "attachment-1" }) },
      resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]) },
      certificateBodyDAL: { create: vi.fn().mockResolvedValue({}) },
      certificateSecretDAL: { create: vi.fn().mockResolvedValue({}) },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: {
        encryptWithKmsKey: vi.fn().mockResolvedValue(async ({ plainText }: { plainText: Buffer }) => ({
          cipherTextBlob: plainText
        }))
      },
      projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
      licenseService: { getPlan: vi.fn().mockResolvedValue({ isLimited: () => false }) },
      usageMeteringService: { emit: vi.fn() },
      projectPermissionService: {
        getProjectPermission: vi
          .fn()
          .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }))
      },
      applicationPermissionService: {
        getApplicationPermission: vi.fn().mockImplementation(async ({ applicationId }: { applicationId: string }) => {
          if (applicationId === "app-a" && !isMemberOfOriginalApplication) {
            throw new PermissionDeniedError({ message: "You are not a member of this certificate-application." });
          }
          return Permission.fromRules({
            rules: applicationId === "app-a" ? originalPermissions : [{ action: "manage", subject: "all" }]
          });
        })
      }
    } as unknown as TDeps;
    return {
      service: certificateServiceFactory(deps),
      approvalPolicyService,
      certificateDAL,
      certificatePolicyService
    };
  };

  const buildCertificatePem = async () => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "0a1b2c",
      name: "CN=web.example.com",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2026-04-01"),
      keys,
      signingAlgorithm: ALG
    });
    return certificate.toString("pem");
  };

  it("refuses an importer who can't revoke the deleted original directly when no approval policy covers it", async () => {
    const { service } = buildReimportService({
      originalPermissions: [
        {
          action: ApplicationCertificatePermissionActions.RequestRevocation,
          subject: ApplicationPermissionSub.Certificates
        }
      ]
    });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow(
      new PermissionBoundaryError({
        message:
          "Certificate 'web' was deleted from Application 'app-a'. Importing it again needs permission to revoke it in 'app-a'.",
        details: { missingPermissions: [{ action: "delete", subject: "certificates" }] }
      })
    );
  });

  it("explains the refusal when the importer has no permission on the deleted original's Application", async () => {
    const { service } = buildReimportService({ originalPermissions: [] });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow(
      new PermissionBoundaryError({
        message:
          "Certificate 'web' was deleted from Application 'app-a'. Importing it again needs permission to revoke it in 'app-a'.",
        details: { missingPermissions: [{ action: "request-revocation", subject: "certificates" }] }
      })
    );
  });

  it("names neither the certificate nor its Application to an importer who isn't a member of that Application", async () => {
    const { service } = buildReimportService({ isMemberOfOriginalApplication: false });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow(
      "Importing this certificate again needs permission to revoke a deleted copy of it in an Application you don't have access to."
    );
  });

  it("skips the check for a deleted record in the same Application and profile as the import", async () => {
    const { service, approvalPolicyService } = buildReimportService({
      policyByScope: { "app-a/web-servers": originalPolicy }
    });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        applicationId: "app-a",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow("stop here");
    expect(approvalPolicyService.matchPolicy).not.toHaveBeenCalled();
  });

  it("refuses an import where the deleted original's revocation approval policy would not apply", async () => {
    const { service } = buildReimportService({ policyByScope: { "app-a/web-servers": originalPolicy } });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        applicationId: "app-b",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow(
      new BadRequestError({
        message:
          "Certificate 'web' is covered by revocation approval policy 'prod-revocations'. Import it into an Application and profile covered by the same policy."
      })
    );
  });

  it("checks every deleted record of the certificate, not only the most recent one", async () => {
    const { service } = buildReimportService({
      policyByScope: { "app-a/web-servers": originalPolicy },
      deletedRecords: [
        { ...deletedOriginal, id: "cert-1", applicationId: "app-b", deletedAt: new Date("2026-11-01T00:00:00.000Z") },
        deletedOriginal
      ]
    });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        applicationId: "app-b",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow("is covered by revocation approval policy 'prod-revocations'");
  });

  it("refuses an import into another profile of the same Application that the policy does not cover", async () => {
    const { service } = buildReimportService({
      policyByScope: { "app-a/old-servers": originalPolicy },
      deletedRecords: [{ ...deletedOriginal, profileId: "profile-0" }]
    });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        applicationId: "app-a",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow("is covered by revocation approval policy 'prod-revocations'");
  });

  it("refuses under the serial lock when the certificate was deleted again after the checks ran", async () => {
    const { service, certificateDAL, certificatePolicyService } = buildReimportService({
      deletedRecords: [],
      deletedRecordsUnderLock: [{ ...deletedOriginal, id: "cert-3" }]
    });
    certificatePolicyService.validateCertificateRequest.mockResolvedValue({ isValid: true, errors: [], warnings: [] });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow("was deleted while it was being imported. Import it again.");
    expect(certificateDAL.lockSerialNumber).toHaveBeenCalled();
    expect(certificateDAL.create).not.toHaveBeenCalled();
  });

  it("allows the import where the same approval policy covers the new certificate", async () => {
    const { service, approvalPolicyService } = buildReimportService({
      policyByScope: { "app-a/old-servers": originalPolicy, "app-a/web-servers": originalPolicy },
      deletedRecords: [{ ...deletedOriginal, profileId: "profile-0" }]
    });

    await expect(
      service.importCert({
        ...actor,
        projectId: "project-1",
        applicationId: "app-a",
        profileId: "profile-1",
        certificatePem: await buildCertificatePem()
      })
    ).rejects.toThrow("stop here");
    expect(approvalPolicyService.matchPolicy).toHaveBeenCalledTimes(2);
  });
});

describe("certificate revocation behind an approval policy", () => {
  const applicationCertificate = {
    ...liveCertificate,
    applicationId: "app-1",
    profileId: "profile-1",
    caId: "ca-1",
    altNames: null
  };

  const externalCa = {
    id: "ca-1",
    name: "aws-pca",
    projectId: "project-1",
    status: "active",
    enableDirectIssuance: true,
    externalCa: { id: "external-ca-1", type: CaType.AWS_PCA },
    internalCa: null
  };

  const internalCa = {
    id: "ca-1",
    name: "root",
    projectId: "project-1",
    status: "active",
    enableDirectIssuance: true,
    externalCa: null,
    internalCa: { id: "internal-ca-1", keyAlgorithm: "RSA_2048", notAfter: new Date("2099-01-01T00:00:00.000Z") }
  };

  const revocationPolicy = {
    id: "policy-1",
    name: "prod-revocations",
    maxRequestTtl: null,
    steps: [{ requiredApprovals: 1, approvers: [{ type: ApproverType.User, id: "user-2" }], approverCount: 1 }]
  };

  const notifiedRevocation = { id: "approval-request-1", type: ApprovalPolicyType.CertRevocation };
  const approvedRevocation = {
    id: "approval-request-1",
    type: ApprovalPolicyType.CertRevocation,
    projectId: "project-1",
    organizationId: "org-1",
    requesterId: "user-1",
    requesterName: "Ada Lovelace",
    requesterEmail: "requester@example.com",
    machineIdentityId: null,
    requestData: {
      version: "1",
      requestData: {
        certificateId: "cert-1",
        serialNumber: applicationCertificate.serialNumber,
        commonName: applicationCertificate.commonName,
        profileId: "profile-1",
        profileName: "web-servers",
        applicationId: "app-1",
        revocationReason: CrlReason.KEY_COMPROMISE
      }
    }
  } as unknown as TApprovalRequestView;

  type TAuditLog = { event: { type: EventType; metadata: Record<string, unknown> } };

  const buildRevocationService = ({
    ca = externalCa as object,
    applicationPermissions = [{ action: "manage", subject: "all" }] as { action: string | string[]; subject: string }[]
  } = {}) => {
    let stored: Record<string, unknown> = { ...applicationCertificate };
    const otherRecordsUpdate = vi.fn().mockResolvedValue([]);
    const certificateDAL = {
      findById: vi.fn().mockImplementation(async () => stored),
      findByIdForUpdate: vi.fn().mockImplementation(async () => stored),
      update: vi.fn().mockImplementation(async (filter: object, data: Record<string, unknown>, trx?: Knex) => {
        if ("$in" in filter) return otherRecordsUpdate(filter, data, trx) as Promise<unknown[]>;
        stored = { ...stored, ...data };
        return [stored];
      }),
      transaction: vi.fn().mockImplementation(async (run: (trx: Knex) => Promise<unknown>) => run(tx)),
      findPendingRevocationApprovalRequest: vi.fn().mockResolvedValue(undefined),
      primaryNode: vi.fn().mockReturnValue(primaryDb),
      findByThumbprintInOrg: vi.fn().mockResolvedValue([]),
      lockSerialNumber: vi.fn().mockResolvedValue(undefined),
      findSameCertificateRecords: vi.fn().mockResolvedValue([])
    };
    const certificateAuthorityDAL = { findByIdWithAssociatedCa: vi.fn().mockResolvedValue(ca) };
    const certificateProfileDAL = {
      findById: vi.fn().mockResolvedValue({ id: "profile-1", slug: "web-servers" })
    };
    const certificateAuthorityService = { revokeCertificate: vi.fn().mockResolvedValue({ alreadyRevoked: false }) };
    const certificateAlertEventEmitter = { notify: vi.fn().mockResolvedValue(undefined) };
    const auditLogService = { createAuditLog: vi.fn().mockResolvedValue(undefined) };
    const approvalPolicyService = { matchPolicy: vi.fn().mockResolvedValue(revocationPolicy) };
    const approvalRequestService = {
      createRequestFromPolicy: vi.fn().mockResolvedValue({
        request: { id: "approval-request-1", requesterName: "Ada Lovelace", requesterEmail: "ada@example.com" },
        notifyApprovers: vi.fn().mockResolvedValue(undefined)
      }),
      within: vi.fn()
    };
    approvalRequestService.within.mockReturnValue(approvalRequestService);
    const certificateActionRequestChecks = {
      findUndecidableRequestIds: vi.fn().mockResolvedValue(new Set<string>())
    };
    const lifecycleTx = {
      lockRequest: vi.fn().mockImplementation(async () => ({
        status: ApprovalRequestStatus.Pending,
        ...((await certificateDAL.findPendingRevocationApprovalRequest.mock.results.at(-1)?.value) as object)
      })),
      closePendingRequest: vi.fn().mockResolvedValue(true)
    };
    const approvalLifecycleService = {
      notifyApprovedActionFailed: vi.fn().mockResolvedValue(undefined),
      within: vi.fn().mockReturnValue(lifecycleTx)
    };
    const pkiApplicationDAL = { findById: vi.fn().mockResolvedValue({ id: "app-1", name: "web" }) };
    const licenseService = { getPlan: vi.fn().mockResolvedValue({ has: () => true }) };
    const signerDAL = { findOne: vi.fn().mockResolvedValue(undefined) };

    const orgDAL = {
      findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null }),
      findMembership: vi
        .fn()
        .mockImplementation(async ({ $in }: { $in: { actorUserId: string[] } }) =>
          $in.actorUserId.map((actorUserId) => ({ actorUserId, isActive: true, status: "accepted" }))
        ),
      findActorsWithActiveOrgAccess: vi
        .fn()
        .mockImplementation(async ({ userIds, identityIds }: { userIds: string[]; identityIds: string[] }) => ({
          userIds: new Set(userIds),
          identityIds: new Set(identityIds)
        }))
    };
    const machineIdentityService = { findById: vi.fn().mockResolvedValue(deployBot()) };
    const actorContextService = {
      forPrincipal: vi.fn().mockImplementation(async ({ principal, orgId }: { principal: unknown; orgId: string }) => ({
        principal,
        org: { id: orgId }
      }))
    };
    const userDAL = {
      findById: vi.fn().mockResolvedValue({ firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" }),
      find: vi.fn().mockResolvedValue([])
    };
    const applicationPermissionService = {
      getApplicationPermission: vi.fn().mockResolvedValue(Permission.fromRules({ rules: applicationPermissions }))
    };
    const deps = {
      certificateDAL,
      certificateAuthorityService,
      certificateAlertEventEmitter,
      auditLogService,
      approvalPolicyService,
      approvalRequestService,
      certificateActionRequestChecks,
      approvalLifecycleService,
      certificateAuthorityDAL,
      certificateAuthorityCrlDAL: { primaryNode: vi.fn() },
      internalCertificateAuthorityDAL: { update: vi.fn().mockResolvedValue([]) },
      keyStore: { acquireLock: vi.fn().mockRejectedValue(new Error("redis unavailable")) },
      certificateProfileDAL,
      certificateSyncDAL: { findPkiSyncIdsByCertificateId: vi.fn().mockResolvedValue([]) },
      pkiSyncDAL: { find: vi.fn().mockResolvedValue([]) },
      pkiSyncQueue: { queuePkiSyncLinkMatchingCertificates: vi.fn().mockResolvedValue(undefined) },
      pkiApplicationDAL,
      resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]) },
      signerDAL,
      userDAL,
      machineIdentityService,
      actorContextService,
      orgDAL,
      usageMeteringService: { emit: vi.fn() },
      projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
      licenseService,
      telemetryService: { sendPostHogEvents: vi.fn().mockResolvedValue(undefined) },
      applicationPermissionService
    } as unknown as TDeps;

    return {
      service: certificateServiceFactory(deps),
      userDAL,
      machineIdentityService,
      actorContextService,
      orgDAL,
      applicationPermissionService,
      certificateDAL,
      otherRecordsUpdate,
      certificateAuthorityDAL,
      certificateProfileDAL,
      certificateAuthorityService,
      certificateAlertEventEmitter,
      approvalPolicyService,
      approvalRequestService,
      certificateActionRequestChecks,
      approvalLifecycleService,
      lifecycleTx,
      auditLogService,
      pkiApplicationDAL,
      licenseService,
      signerDAL,
      storedCertificate: () => stored,
      auditEvents: () => auditLogService.createAuditLog.mock.calls.map(([log]) => (log as TAuditLog).event)
    };
  };

  const revokeRequest = { id: "cert-1", revocationReason: CrlReason.KEY_COMPROMISE, ...actor };

  describe("revokeCert", () => {
    it("opens an approval request with the requester's reason instead of revoking", async () => {
      const ctx = buildRevocationService();

      const result = await ctx.service.revokeCert(revokeRequest);

      expect(result).toMatchObject({
        status: CertificateRevocationStatus.PendingApproval,
        approvalRequestId: "approval-request-1",
        requesterName: "Ada Lovelace",
        requesterEmail: "ada@example.com",
        approvalPolicyId: "policy-1",
        approvalPolicyName: "prod-revocations",
        applicationName: "web"
      });
      expect(ctx.approvalRequestService.createRequestFromPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          requestData: expect.objectContaining({
            certificateId: "cert-1",
            revocationReason: CrlReason.KEY_COMPROMISE
          }) as unknown
        })
      );
      expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
    });

    it("refuses to open a request for a certificate from a PQC CA once the license no longer includes PQC", async () => {
      const mlDsaCa = { ...internalCa, internalCa: { ...internalCa.internalCa, keyAlgorithm: "ML-DSA-65" } };
      const ctx = buildRevocationService({ ca: mlDsaCa });
      ctx.licenseService.getPlan.mockResolvedValue({ has: () => false });

      await expect(ctx.service.revokeCert(revokeRequest)).rejects.toThrow(
        "Your license does not include PQC algorithms."
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
    });

    it("refuses to open a request when another revocation committed after the certificate was read", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findByIdForUpdate.mockImplementationOnce(async () => ({
        ...ctx.storedCertificate(),
        status: CertStatus.REVOKED
      }));

      await expect(ctx.service.revokeCert(revokeRequest)).rejects.toThrow("is already revoked.");
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    describe("from a Google Cloud CA Service CA", () => {
      const gcpCasCa = (tier: string) => ({
        ...externalCa,
        name: "gcp-cas",
        externalCa: {
          id: "external-ca-1",
          type: CaType.GCP_CAS,
          configuration: { caPoolName: "projects/my-project/locations/us-central1/caPools/my-pool", tier }
        }
      });

      it("refuses a DevOps tier pool's certificate before opening a request or calling Google", async () => {
        const ctx = buildRevocationService({ ca: gcpCasCa("devops") });

        await expect(ctx.service.revokeCert(revokeRequest)).rejects.toThrow(
          new BadRequestError({
            message:
              "Certificates issued from a DevOps tier pool can't be revoked. Google Cloud CA Service supports revoking only in Enterprise tier pools."
          })
        );
        expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
        expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
        expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
      });

      it("revokes an Enterprise tier pool's certificate at Google", async () => {
        const ctx = buildRevocationService({ ca: gcpCasCa("enterprise") });
        ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);

        const result = await ctx.service.revokeCert(revokeRequest);

        expect(result.status).toBe(CertificateRevocationStatus.Revoked);
        expect(ctx.certificateAuthorityService.revokeCertificate).toHaveBeenCalledWith(
          expect.objectContaining({ caId: "ca-1", reason: CrlReason.KEY_COMPROMISE })
        );
      });
    });

    it("refuses a certificate a code signing signer uses, even while the replica hasn't seen the signer", async () => {
      const ctx = buildRevocationService();
      ctx.signerDAL.findOne.mockImplementation(async (_filter: unknown, db?: unknown) =>
        db === primaryDb ? { id: "signer-1" } : undefined
      );

      await expect(ctx.service.revokeCert(revokeRequest)).rejects.toThrow(
        "This certificate is in use by a code signing signer. Revoke it from the signer instead."
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
    });

    it("locks the pending request before reading whether its approvers can still approve it", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findPendingRevocationApprovalRequest.mockResolvedValue({
        id: "approval-request-0",
        expiresAt: new Date(Date.now() + 60_000)
      });

      await expect(ctx.service.revokeCert(revokeRequest)).rejects.toBeInstanceOf(BadRequestError);
      expect(ctx.lifecycleTx.lockRequest).toHaveBeenCalledWith("approval-request-0");
      expect(ctx.lifecycleTx.lockRequest.mock.invocationCallOrder[0]).toBeLessThan(
        ctx.certificateActionRequestChecks.findUndecidableRequestIds.mock.invocationCallOrder[0]
      );
    });

    it("refuses without replacing anything when the pending request was decided while waiting for its lock", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findPendingRevocationApprovalRequest.mockResolvedValue({
        id: "approval-request-0",
        expiresAt: null
      });
      ctx.lifecycleTx.lockRequest.mockResolvedValue({
        id: "approval-request-0",
        status: ApprovalRequestStatus.Approved,
        expiresAt: null
      });
      ctx.certificateActionRequestChecks.findUndecidableRequestIds.mockResolvedValue(new Set(["approval-request-0"]));

      await expect(ctx.service.revokeCert(revokeRequest)).rejects.toThrow(
        "An earlier revocation request for certificate 'web' was decided while you were making this one. Check the certificate's status and try again."
      );
      expect(ctx.lifecycleTx.closePendingRequest).not.toHaveBeenCalled();
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    describe("when the pending request's approvers can no longer approve it", () => {
      const stuckRequest = {
        ...approvedRevocation,
        id: "approval-request-0",
        type: ApprovalPolicyType.CertRevocation,
        status: ApprovalRequestStatus.Cancelled
      };

      const buildStuck = () => {
        const ctx = buildRevocationService();
        ctx.certificateDAL.findPendingRevocationApprovalRequest.mockResolvedValue({
          id: "approval-request-0",
          expiresAt: null
        });
        ctx.certificateActionRequestChecks.findUndecidableRequestIds.mockResolvedValue(new Set(["approval-request-0"]));
        ctx.lifecycleTx.lockRequest.mockResolvedValue({ ...stuckRequest, status: ApprovalRequestStatus.Pending });
        return ctx;
      };

      it("cancels it and opens a new request from the current policy", async () => {
        const ctx = buildStuck();

        const result = await ctx.service.revokeCert(revokeRequest);

        expect(ctx.lifecycleTx.closePendingRequest).toHaveBeenCalledWith(
          "approval-request-0",
          ApprovalRequestStatus.Cancelled
        );
        expect(ctx.approvalRequestService.within).toHaveBeenCalledWith(tx);
        expect(ctx.approvalRequestService.createRequestFromPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            policy: expect.objectContaining({
              id: revocationPolicy.id,
              steps: [
                {
                  name: null,
                  requiredApprovals: 1,
                  notifyApprovers: null,
                  approvers: [{ type: ApproverType.User, id: "user-2" }]
                }
              ]
            }) as unknown
          })
        );
        expect(result).toMatchObject({
          status: CertificateRevocationStatus.PendingApproval,
          approvalRequestId: "approval-request-1"
        });
        expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
      });

      it("records the cancellation as Infisical's, with the reason and the original requester", async () => {
        const ctx = buildStuck();

        await ctx.service.revokeCert(revokeRequest);

        expect(ctx.auditLogService.createAuditLog).toHaveBeenCalledWith({
          projectId: "project-1",
          actor: { type: ActorType.PLATFORM, metadata: {} },
          event: {
            type: EventType.APPROVAL_REQUEST_CANCEL,
            metadata: {
              policyType: ApprovalPolicyType.CertRevocation,
              approvalRequestId: "approval-request-0",
              requesterName: "Ada Lovelace",
              requesterEmail: "requester@example.com",
              reason: "The request's approvers can no longer approve it, so a new revocation request replaced it.",
              certificateId: "cert-1",
              certificateName: applicationCertificate.commonName,
              commonName: applicationCertificate.commonName,
              profileName: "web-servers"
            }
          }
        });
      });

      it("tells the requester it was decided meanwhile when cancelling finds it no longer pending", async () => {
        const ctx = buildStuck();
        ctx.lifecycleTx.closePendingRequest.mockResolvedValue(false);

        await expect(ctx.service.revokeCert(revokeRequest)).rejects.toThrow(
          new BadRequestError({
            message: `An earlier revocation request for certificate '${applicationCertificate.friendlyName}' was decided while you were making this one. Check the certificate's status and try again.`
          })
        );
        expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
        expect(ctx.auditLogService.createAuditLog).not.toHaveBeenCalled();
      });
    });

    it("refuses a thumbprint that matches more than one certificate in the organization", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findByThumbprintInOrg.mockResolvedValue([
        { ...applicationCertificate, id: "cert-1" },
        { ...applicationCertificate, id: "cert-2" }
      ]);

      await expect(
        ctx.service.revokeCert({ thumbprint: "ab".repeat(32), revocationReason: CrlReason.KEY_COMPROMISE, ...actor })
      ).rejects.toThrow(
        "Multiple certificates match the provided thumbprint. Revoke by certificate ID or serial number instead"
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
    });

    it("revokes the active certificate when a thumbprint matches it and the deleted record it was re-imported from", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findByThumbprintInOrg.mockResolvedValue([
        { ...applicationCertificate, id: "cert-1" },
        { ...applicationCertificate, id: "cert-0", deletedAt: new Date("2026-10-01T00:00:00.000Z") }
      ]);

      const result = await ctx.service.revokeCert({
        thumbprint: "ab".repeat(32),
        revocationReason: CrlReason.KEY_COMPROMISE,
        ...actor
      });

      expect(result.status).toBe(CertificateRevocationStatus.Revoked);
      expect(ctx.certificateDAL.update).toHaveBeenCalledWith(
        { id: "cert-1" },
        expect.objectContaining({ status: CertStatus.REVOKED }),
        expect.anything()
      );
    });

    const deletedCertificate = { ...applicationCertificate, deletedAt: new Date("2026-10-01T00:00:00.000Z") };
    const reimportedCertificate = { ...applicationCertificate, id: "cert-2" };

    it("revokes the active copy when the deleted record of the same certificate is revoked", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findById.mockResolvedValue(deletedCertificate);
      ctx.certificateDAL.findSameCertificateRecords.mockResolvedValue([reimportedCertificate, deletedCertificate]);
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue(reimportedCertificate);

      const result = await ctx.service.revokeCert(revokeRequest);

      expect(result.status).toBe(CertificateRevocationStatus.Revoked);
      expect(ctx.certificateDAL.findSameCertificateRecords).toHaveBeenCalledWith(
        {
          serialNumbers: expect.arrayContaining([applicationCertificate.serialNumber]) as string[],
          caId: "ca-1",
          fingerprintSha256: deletedCertificate.fingerprintSha256
        },
        primaryDb
      );
      expect(ctx.certificateDAL.update).toHaveBeenCalledWith(
        { id: "cert-2" },
        expect.objectContaining({ status: CertStatus.REVOKED }),
        tx
      );
      expect(ctx.otherRecordsUpdate).toHaveBeenCalledWith(
        { $in: { id: [deletedCertificate.id] } },
        expect.objectContaining({ status: CertStatus.REVOKED, revocationReason: expect.any(Number) as number }),
        tx
      );
    });

    it("asks for approval under the active copy's policy when the deleted record is revoked", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findById.mockResolvedValue(deletedCertificate);
      ctx.certificateDAL.findSameCertificateRecords.mockResolvedValue([reimportedCertificate]);

      const result = await ctx.service.revokeCert(revokeRequest);

      expect(result.status).toBe(CertificateRevocationStatus.PendingApproval);
      expect(ctx.approvalRequestService.createRequestFromPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          requestData: expect.objectContaining({ certificateId: "cert-2" }) as unknown
        })
      );
      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
    });

    it("records every other record of the certificate it revokes in the audit log, under the serial lock", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findSameCertificateRecords.mockResolvedValue([{ ...deletedCertificate, id: "cert-0" }]);
      ctx.otherRecordsUpdate.mockResolvedValue([{ ...deletedCertificate, id: "cert-0" }]);

      await ctx.service.revokeCert(revokeRequest);

      expect(ctx.otherRecordsUpdate).toHaveBeenCalledWith(
        { $in: { id: ["cert-0"] } },
        expect.objectContaining({
          status: CertStatus.REVOKED,
          revokedByActorType: ActorType.USER,
          revokedByActorId: "user-1",
          revokedByActorName: "Ada Lovelace",
          revokedVia: CertificateChangeVia.Ui
        }),
        tx
      );
      expect(ctx.certificateDAL.lockSerialNumber).toHaveBeenCalledWith(applicationCertificate.serialNumber, tx);
      expect(ctx.certificateDAL.lockSerialNumber.mock.invocationCallOrder[0]).toBeLessThan(
        ctx.otherRecordsUpdate.mock.invocationCallOrder[0]
      );
      expect(ctx.auditLogService.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actor: { type: ActorType.USER, metadata: expect.objectContaining({ userId: "user-1" }) as object },
          event: expect.objectContaining({
            type: EventType.REVOKE_CERT,
            metadata: expect.objectContaining({
              certId: "cert-0",
              source: CertificateRevocationSource.SameCertificate,
              revokedThroughCertId: applicationCertificate.id,
              revokedThroughCertName: applicationCertificate.friendlyName
            }) as object
          }) as object
        })
      );
    });

    it("sends revocation alerts for another live record of the certificate it revokes", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findSameCertificateRecords.mockResolvedValue([{ ...applicationCertificate, id: "cert-3" }]);
      ctx.otherRecordsUpdate.mockResolvedValue([{ ...applicationCertificate, id: "cert-3" }]);

      await ctx.service.revokeCert(revokeRequest);

      expect(ctx.certificateAlertEventEmitter.notify).toHaveBeenCalledWith(
        expect.objectContaining({ certificateId: "cert-3" })
      );
    });

    it("refuses under the serial lock on an internal CA when the certificate is imported again while it is being revoked", async () => {
      const ctx = buildRevocationService({ ca: internalCa });
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findById.mockResolvedValue(deletedCertificate);
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue(deletedCertificate);
      ctx.certificateDAL.findSameCertificateRecords.mockImplementation(async (_filter: unknown, trx: unknown) =>
        trx === tx ? [reimportedCertificate] : []
      );

      await expect(ctx.service.revokeCert(revokeRequest)).rejects.toThrow(
        "was imported again while it was being revoked. Revoke it again so the imported certificate's permissions and approval policy apply."
      );
      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
    });

    it("revokes the copy imported mid-revocation once an external CA has already revoked the certificate", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findById.mockResolvedValue(deletedCertificate);
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue(deletedCertificate);
      ctx.certificateDAL.findSameCertificateRecords.mockImplementation(async (_filter: unknown, trx: unknown) =>
        trx === tx ? [reimportedCertificate] : []
      );
      ctx.otherRecordsUpdate.mockResolvedValue([reimportedCertificate]);

      const result = await ctx.service.revokeCert(revokeRequest);

      expect(result.status).toBe(CertificateRevocationStatus.Revoked);
      expect(ctx.certificateAuthorityService.revokeCertificate).toHaveBeenCalled();
      expect(ctx.otherRecordsUpdate).toHaveBeenCalled();
      expect(ctx.certificateAlertEventEmitter.notify).toHaveBeenCalledWith(
        expect.objectContaining({ certificateId: "cert-2" })
      );
    });

    it("revokes a deleted certificate that has no copy still on record", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findById.mockResolvedValue(deletedCertificate);
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue(deletedCertificate);

      const result = await ctx.service.revokeCert(revokeRequest);

      expect(result.status).toBe(CertificateRevocationStatus.Revoked);
      expect(ctx.certificateDAL.update).toHaveBeenCalledWith({ id: "cert-1" }, expect.anything(), tx);
    });

    it("refuses a thumbprint that matches only deleted certificates, more than one of them", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findByThumbprintInOrg.mockResolvedValue([
        { ...applicationCertificate, id: "cert-1", deletedAt: new Date("2026-10-02T00:00:00.000Z") },
        { ...applicationCertificate, id: "cert-0", deletedAt: new Date("2026-10-01T00:00:00.000Z") }
      ]);

      await expect(
        ctx.service.revokeCert({ thumbprint: "ab".repeat(32), revocationReason: CrlReason.KEY_COMPROMISE, ...actor })
      ).rejects.toThrow("Several deleted certificates match this thumbprint. Revoke by certificate ID instead.");
    });

    it("opens a request when a group's members cover a step's required approvals", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue({
        ...revocationPolicy,
        steps: [{ requiredApprovals: 3, approvers: [{ type: ApproverType.Group, id: "group-1" }], approverCount: 3 }]
      });

      await expect(ctx.service.revokeCert(revokeRequest)).resolves.toMatchObject({
        status: CertificateRevocationStatus.PendingApproval
      });
      expect(ctx.approvalRequestService.createRequestFromPolicy).toHaveBeenCalled();
    });

    describe("when the pending request expires at this very moment", () => {
      const now = new Date("2026-11-16T12:00:00.000Z");

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(now);
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("still treats it as waiting for approval, as the approval service does", async () => {
        const ctx = buildRevocationService();
        ctx.certificateDAL.findPendingRevocationApprovalRequest.mockResolvedValue({
          id: "approval-request-0",
          expiresAt: new Date(now)
        });

        const error = await ctx.service.revokeCert(revokeRequest).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BadRequestError);
        expect((error as Error).message).toBe(
          `A revocation of certificate '${applicationCertificate.friendlyName}' is already waiting for approval.`
        );
        expect(ctx.lifecycleTx.closePendingRequest).not.toHaveBeenCalled();
        expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      });
    });

    it("tells the requester the earlier request was decided meanwhile when expiring it finds it no longer pending", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findPendingRevocationApprovalRequest.mockResolvedValue({
        id: "approval-request-0",
        expiresAt: new Date(Date.now() - 60_000)
      });
      ctx.lifecycleTx.closePendingRequest.mockResolvedValue(false);

      await expect(ctx.service.revokeCert(revokeRequest)).rejects.toThrow(
        new BadRequestError({
          message: `An earlier revocation request for certificate '${applicationCertificate.friendlyName}' was decided while you were making this one. Check the certificate's status and try again.`
        })
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("refuses a revocation request from an actor that is neither a user nor a machine identity", async () => {
      const ctx = buildRevocationService();

      await expect(
        ctx.service.revokeCert({
          ...revokeRequest,
          actor: {
            ...actor.actor,
            principal: { type: ActorType.PLATFORM, id: "platform" }
          } as unknown as TActorContext
        })
      ).rejects.toThrow(
        new BadRequestError({ message: "Only users and machine identities can request a certificate revocation" })
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
      expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
    });

    it("revokes immediately when no policy matches", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);

      const result = await ctx.service.revokeCert(revokeRequest);

      expect(result.status).toBe(CertificateRevocationStatus.Revoked);
      expect(ctx.storedCertificate().status).toBe(CertStatus.REVOKED);
      expect(ctx.storedCertificate()).toMatchObject({
        revokedByActorType: ActorType.USER,
        revokedByActorId: "user-1",
        revokedByActorName: "Ada Lovelace",
        revokedVia: CertificateChangeVia.Ui
      });
      expect(ctx.certificateAuthorityService.revokeCertificate).toHaveBeenCalledWith(
        expect.objectContaining({ serialNumber: applicationCertificate.serialNumber })
      );
      expect(ctx.approvalRequestService.createRequestFromPolicy).not.toHaveBeenCalled();
    });

    it("credits the certificate authority, with no reason, when it had already revoked the certificate", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateAuthorityService.revokeCertificate.mockResolvedValue({ alreadyRevoked: true });

      await ctx.service.revokeCert(revokeRequest);

      expect(ctx.storedCertificate()).toMatchObject({
        status: CertStatus.REVOKED,
        revocationReason: revocationReasonToCrlCode(CrlReason.UNSPECIFIED),
        revokedByActorType: ActorType.PLATFORM,
        revokedByActorId: null,
        revokedByActorName: null,
        revokedVia: CertificateChangeVia.CertificateAuthority
      });
    });

    it("still revokes, without a name, when the revoker's name can't be read", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.userDAL.findById.mockRejectedValue(new Error("connection terminated"));

      await ctx.service.revokeCert(revokeRequest);

      expect(ctx.storedCertificate()).toMatchObject({
        status: CertStatus.REVOKED,
        revokedByActorId: "user-1",
        revokedByActorName: null,
        revokedVia: CertificateChangeVia.Ui
      });
    });

    it("refuses a direct revocation when the certificate was revoked meanwhile, without writing it again", async () => {
      const ctx = buildRevocationService();
      ctx.approvalPolicyService.matchPolicy.mockResolvedValue(null);
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue({ ...applicationCertificate, status: CertStatus.REVOKED });

      const error = await ctx.service.revokeCert(revokeRequest).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe(`Certificate '${applicationCertificate.friendlyName}' is already revoked.`);
      expect(ctx.certificateDAL.findByIdForUpdate).toHaveBeenCalledWith("cert-1", tx);
      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
    });

    it("reads the certificate and its profile from the primary to decide whether approval is needed", async () => {
      const ctx = buildRevocationService();

      await ctx.service.revokeCert(revokeRequest);

      expect(ctx.certificateDAL.findById).toHaveBeenCalledWith("cert-1", primaryDb);
      expect(ctx.certificateProfileDAL.findById).toHaveBeenCalledWith("profile-1", primaryDb);
    });
  });

  describeCertificateActionRequestRules({
    label: "Revocation",
    noun: "revocation",
    verb: "revoke",
    policyName: revocationPolicy.name,
    requestAction: "request-revocation",
    actPermissions: [{ action: "delete", subject: "certificates" }],
    cannotActPermissions: [{ action: ["read", "list"], subject: "certificates" }],
    pendingStatus: CertificateRevocationStatus.PendingApproval,
    actedStatus: CertificateRevocationStatus.Revoked,
    build: (opts) => {
      const ctx = buildRevocationService(opts);
      return {
        ...ctx,
        act: () => ctx.service.revokeCert(revokeRequest),
        findPending: ctx.certificateDAL.findPendingRevocationApprovalRequest,
        untouched: () =>
          ctx.storedCertificate().status === CertStatus.ACTIVE &&
          ctx.certificateAuthorityService.revokeCertificate.mock.calls.length === 0
      };
    }
  });

  describe("revokeOwnedCertificate", () => {
    it("revokes a code signing signer's certificate, which the revoke route refuses", async () => {
      const ctx = buildRevocationService();
      ctx.signerDAL.findOne.mockResolvedValue({ id: "signer-1" });

      await ctx.service.revokeOwnedCertificate({
        certificateId: "cert-1",
        revocationReason: CrlReason.CESSATION_OF_OPERATION,
        orgId: "org-1",
        revokedBy: { actorType: ActorType.USER, actorId: "user-1", via: CertificateChangeVia.Ui }
      });

      expect(ctx.certificateAuthorityService.revokeCertificate).toHaveBeenCalled();
      expect(ctx.storedCertificate().status).toBe(CertStatus.REVOKED);
    });
  });

  describeApprovedCertificateActionRequesterChecks({
    noun: "revocation",
    requestAction: "request-revocation",
    failedEvent: EventType.CERT_REVOCATION_FAILED,
    build: () => {
      const ctx = buildRevocationService();
      return {
        ...ctx,
        approve: (requester = {}) =>
          ctx.service.revokeApprovedCertificate({
            ...approvedRevocation,
            ...requester
          } as unknown as TApprovalRequestView),
        acted: () => ctx.storedCertificate().status === CertStatus.REVOKED,
        markAlreadyDone: () =>
          ctx.certificateDAL.findById.mockResolvedValue({ ...ctx.storedCertificate(), status: CertStatus.REVOKED }),
        failCertificateRead: () => ctx.certificateDAL.findById.mockRejectedValue(new Error("connection terminated"))
      };
    }
  });

  it("says the certificate no longer exists, not that the requester lost access, when its row is gone", async () => {
    const ctx = buildRevocationService();
    ctx.applicationPermissionService.getApplicationPermission.mockResolvedValue(
      Permission.fromRules({ rules: [{ action: ["read", "list"], subject: "certificates" }] })
    );
    ctx.certificateDAL.findById.mockResolvedValue(undefined);

    await ctx.service.revokeApprovedCertificate(approvedRevocation);

    expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/^Certificate '.+' no longer exists\.$/)
    );
  });

  it.each([
    [
      "is still active, says to request revocation of the copy",
      CertStatus.ACTIVE,
      `Certificate '${applicationCertificate.friendlyName}' was deleted and imported again after this request was made. Request revocation of the imported certificate instead, so its approval policy applies.`
    ],
    ["was already revoked, records nothing", CertStatus.REVOKED, null]
  ])(
    "for a refused requester of a certificate deleted and imported again whose copy %s",
    async (_label, copyStatus, reason) => {
      const ctx = buildRevocationService();
      ctx.applicationPermissionService.getApplicationPermission.mockResolvedValue(
        Permission.fromRules({ rules: [{ action: ["read", "list"], subject: "certificates" }] })
      );
      ctx.certificateDAL.findById.mockResolvedValue({
        ...applicationCertificate,
        deletedAt: new Date("2026-10-01T00:00:00.000Z")
      });
      ctx.certificateDAL.findSameCertificateRecords.mockResolvedValue([
        { ...applicationCertificate, id: "cert-2", status: copyStatus }
      ]);

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      if (reason) {
        expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
          notifiedRevocation,
          reason
        );
      } else {
        expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
        expect(ctx.auditEvents()).toEqual([]);
      }
    }
  );

  describe("revokeApprovedCertificate", () => {
    it("revokes the certificate and records who requested it", async () => {
      const ctx = buildRevocationService();

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.storedCertificate().status).toBe(CertStatus.REVOKED);
      expect(ctx.storedCertificate()).toMatchObject({
        revokedByActorType: ActorType.USER,
        revokedByActorId: "user-1",
        revokedByActorName: "Ada Lovelace",
        revokedVia: CertificateChangeVia.ApprovalRequest
      });
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.REVOKE_CERT,
          metadata: expect.objectContaining({
            certId: "cert-1",
            applicationId: "app-1",
            applicationName: "web",
            approvalRequestId: "approval-request-1",
            requesterName: "Ada Lovelace",
            requesterEmail: "requester@example.com"
          }) as unknown
        })
      ]);
    });

    it("credits the certificate authority, with no reason, when it had already revoked the certificate", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockResolvedValue({ alreadyRevoked: true });

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.storedCertificate()).toMatchObject({
        status: CertStatus.REVOKED,
        revocationReason: revocationReasonToCrlCode(CrlReason.UNSPECIFIED),
        revokedByActorType: ActorType.PLATFORM,
        revokedByActorId: null,
        revokedVia: CertificateChangeVia.CertificateAuthority
      });
    });

    it("names the CA and doesn't claim the certificate is still active when the CA fails unexpectedly", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(new Error("AWS PCA timed out"));

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.CERT_REVOCATION_FAILED,
          metadata: expect.objectContaining({
            applicationId: "app-1",
            applicationName: "web",
            approvalRequestId: "approval-request-1",
            requesterName: "Ada Lovelace",
            requesterEmail: "requester@example.com",
            error:
              "Revoking the certificate at CA 'aws-pca' (AWS Private CA) failed with an unexpected error. Infisical hasn't marked the certificate as revoked and couldn't confirm its state at the CA. Check its status, and if Infisical shows it as active, request the revocation again with the same reason."
          }) as unknown
        })
      ]);
      const [failure] = ctx.auditEvents();
      expect(failure.metadata.error).not.toContain("still active");
    });

    it("refuses an approved request on a deleted record that was imported again, so the copy's policy applies", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findById.mockResolvedValue({
        ...applicationCertificate,
        deletedAt: new Date("2026-10-01T00:00:00.000Z")
      });
      ctx.certificateDAL.findSameCertificateRecords.mockResolvedValue([{ ...applicationCertificate, id: "cert-2" }]);

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        `Certificate '${applicationCertificate.friendlyName}' was deleted and imported again after this request was made. Request revocation of the imported certificate instead, so its approval policy applies.`
      );
    });

    it("doesn't call a deleted ACME certificate still active when the ACME server can't be asked to revoke it", async () => {
      const acmeCa = { ...externalCa, name: "lets-encrypt", externalCa: { id: "external-ca-3", type: CaType.ACME } };
      const ctx = buildRevocationService({ ca: acmeCa });
      ctx.certificateDAL.findById.mockResolvedValue({
        ...applicationCertificate,
        deletedAt: new Date("2026-10-01T00:00:00.000Z")
      });

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        expect.stringMatching(/Revoke it directly at the ACME server\.$/)
      );
    });

    it("passes on the CA's own message as a complete sentence", async () => {
      const adcsCa = { ...externalCa, name: "corp-adcs", externalCa: { id: "external-ca-2", type: CaType.ADCS } };
      const ctx = buildRevocationService({ ca: adcsCa });
      // The message the ADCS connection throws when its gateway can't be reached, verbatim: no trailing period.
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(
        new BadRequestError({ message: "Unable to connect to gateway, no platform connection details found" })
      );

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        "Revoking the certificate at CA 'corp-adcs' (Microsoft ADCS) failed: Unable to connect to gateway, no platform connection details found. Infisical hasn't marked the certificate as revoked."
      );
      const [[, reason]] = ctx.approvalLifecycleService.notifyApprovedActionFailed.mock.calls as [unknown, string][];
      expect(reason).not.toContain("couldn't confirm");
    });

    it("doesn't blame the CA for a failure before Infisical called it", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityDAL.findByIdWithAssociatedCa.mockRejectedValueOnce(
        new Error("Connection terminated unexpectedly")
      );

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        "An unexpected error stopped the revocation. The certificate is still active."
      );
    });

    it("says the certificate is still active when an internal CA's revocation fails to save", async () => {
      const ctx = buildRevocationService({ ca: internalCa });
      ctx.certificateDAL.update.mockRejectedValue(new Error("Connection terminated unexpectedly"));

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        "An unexpected error stopped the revocation. The certificate is still active."
      );
    });

    it("fails an approved revocation from a PQC CA once the license no longer includes PQC, and says the certificate is still active", async () => {
      const mlDsaCa = { ...internalCa, internalCa: { ...internalCa.internalCa, keyAlgorithm: "ML-DSA-65" } };
      const ctx = buildRevocationService({ ca: mlDsaCa });
      ctx.licenseService.getPlan.mockResolvedValue({ has: () => false });

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        "Your license does not include PQC algorithms. Please upgrade to the Enterprise plan to use a PQC algorithm. The certificate is still active."
      );
    });

    it("fails an approved revocation once a code signing signer uses the certificate, even while the replica hasn't seen the signer", async () => {
      const ctx = buildRevocationService();
      ctx.signerDAL.findOne.mockImplementation(async (_filter: unknown, db?: unknown) =>
        db === primaryDb ? { id: "signer-1" } : undefined
      );

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
      expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        "This certificate is in use by a code signing signer. Revoke it from the signer instead. The certificate is still active."
      );
    });

    it("says the CA accepted the revocation when only Infisical's record of it failed", async () => {
      const adcsCa = { ...externalCa, name: "corp-adcs", externalCa: { id: "external-ca-2", type: CaType.ADCS } };
      const ctx = buildRevocationService({ ca: adcsCa });
      ctx.certificateDAL.update.mockRejectedValue(new Error("Connection terminated unexpectedly"));

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.certificateAuthorityService.revokeCertificate).toHaveBeenCalledTimes(1);
      expect(ctx.storedCertificate().status).toBe(CertStatus.ACTIVE);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        "CA 'corp-adcs' (Microsoft ADCS) accepted the revocation, but Infisical couldn't record it. Request the revocation again with the same reason to record it."
      );
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.CERT_REVOCATION_FAILED,
          metadata: expect.objectContaining({
            error:
              "CA 'corp-adcs' (Microsoft ADCS) accepted the revocation, but Infisical couldn't record it. Request the revocation again with the same reason to record it."
          }) as unknown
        })
      ]);
    });

    it("records nothing when the certificate was revoked meanwhile, after the CA accepted this revocation", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findByIdForUpdate.mockResolvedValue({ ...applicationCertificate, status: CertStatus.REVOKED });

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.certificateAuthorityService.revokeCertificate).toHaveBeenCalledTimes(1);
      expect(ctx.certificateDAL.findByIdForUpdate).toHaveBeenCalledWith("cert-1", tx);
      expect(ctx.certificateDAL.update).not.toHaveBeenCalled();
      expect(ctx.auditEvents()).toEqual([]);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });

    it("reads the certificate's status from the primary after a failed revocation", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(new Error("AWS PCA timed out"));

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.certificateDAL.findById).toHaveBeenCalledTimes(2);
      expect(ctx.certificateDAL.findById).toHaveBeenNthCalledWith(1, "cert-1", primaryDb);
      expect(ctx.certificateDAL.findById).toHaveBeenNthCalledWith(2, "cert-1", primaryDb);
    });

    it("records nothing when the CA call fails but someone else revoked the certificate meanwhile", async () => {
      const adcsCa = { ...externalCa, name: "corp-adcs", externalCa: { id: "external-ca-2", type: CaType.ADCS } };
      const ctx = buildRevocationService({ ca: adcsCa });
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(
        new BadRequestError({ message: "Unable to connect to gateway, no platform connection details found" })
      );
      ctx.certificateDAL.findById
        .mockResolvedValueOnce(applicationCertificate)
        .mockResolvedValueOnce({ ...applicationCertificate, status: CertStatus.REVOKED });

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.auditEvents()).toEqual([]);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });

    it("doesn't say the certificate is still active when it's gone after the failure", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(new Error("AWS PCA timed out"));
      ctx.certificateDAL.findById.mockResolvedValueOnce(applicationCertificate).mockResolvedValueOnce(undefined);

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        "Revoking the certificate at CA 'aws-pca' (AWS Private CA) failed with an unexpected error."
      );
    });

    it("says Infisical couldn't confirm whether the certificate was revoked when its status can't be read after the CA fails", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(new Error("AWS PCA timed out"));
      ctx.certificateDAL.findById
        .mockResolvedValueOnce(applicationCertificate)
        .mockRejectedValueOnce(new Error("Connection terminated unexpectedly"));
      const reason =
        "Infisical couldn't confirm whether the certificate was revoked. Check its status, and if it is still active, request the revocation again with the same reason.";

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.CERT_REVOCATION_FAILED,
          metadata: expect.objectContaining({
            certId: "cert-1",
            applicationId: "app-1",
            approvalRequestId: "approval-request-1",
            error: reason
          }) as unknown
        })
      ]);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledTimes(1);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(notifiedRevocation, reason);
    });

    it("tells the requester and approvers once why the revocation failed", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(new Error("AWS PCA timed out"));

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledTimes(1);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        expect.stringMatching(/^Revoking the certificate at CA 'aws-pca' \(AWS Private CA\) failed/)
      );
    });

    it("sends no failure notice when the certificate is revoked", async () => {
      const ctx = buildRevocationService();

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.storedCertificate().status).toBe(CertStatus.REVOKED);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });

    it("sends no failure notice when the certificate was already revoked", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findById.mockResolvedValue({ ...applicationCertificate, status: CertStatus.REVOKED });

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });

    it("keeps the recorded failure and doesn't throw when the failure notice can't be sent", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(new Error("AWS PCA timed out"));
      ctx.approvalLifecycleService.notifyApprovedActionFailed.mockRejectedValue(new Error("notifications unavailable"));

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.auditEvents().map((event) => event.type)).toEqual([EventType.CERT_REVOCATION_FAILED]);
    });

    it("records the revocation when a step after the CA and the local revoke fails", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAlertEventEmitter.notify.mockRejectedValue(new Error("alert queue unavailable"));

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.certificateAuthorityService.revokeCertificate).toHaveBeenCalledTimes(1);
      expect(ctx.storedCertificate().status).toBe(CertStatus.REVOKED);
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.REVOKE_CERT,
          metadata: expect.objectContaining({ approvalRequestId: "approval-request-1" }) as unknown
        })
      ]);
    });

    it("identifies the certificate in the failure event when it can't be read", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findById.mockRejectedValue(new Error("connection terminated"));

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.certificateAuthorityService.revokeCertificate).not.toHaveBeenCalled();
      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.CERT_REVOCATION_FAILED,
          metadata: expect.objectContaining({
            certId: "cert-1",
            cn: applicationCertificate.commonName,
            serialNumber: applicationCertificate.serialNumber,
            applicationId: "app-1",
            applicationName: "web",
            approvalRequestId: "approval-request-1"
          }) as unknown
        })
      ]);
    });

    it("identifies the certificate in the failure event when it no longer exists", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findById.mockResolvedValue(undefined);

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.CERT_REVOCATION_FAILED,
          metadata: expect.objectContaining({
            certId: "cert-1",
            cn: applicationCertificate.commonName,
            serialNumber: applicationCertificate.serialNumber,
            applicationId: "app-1",
            applicationName: "web",
            error: `Certificate '${applicationCertificate.commonName}' no longer exists.`
          }) as unknown
        })
      ]);
    });

    it("names the certificate by its serial number when it no longer exists and has no common name", async () => {
      const ctx = buildRevocationService();
      ctx.certificateDAL.findById.mockResolvedValue(undefined);
      const { requestData } = approvedRevocation.requestData as { requestData: Record<string, unknown> };
      const unnamedRevocation = {
        ...approvedRevocation,
        requestData: { version: "1", requestData: { ...requestData, commonName: "" } }
      } as unknown as TApprovalRequestView;

      await ctx.service.revokeApprovedCertificate(unnamedRevocation);

      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
        notifiedRevocation,
        `Certificate '${applicationCertificate.serialNumber}' no longer exists.`
      );
    });

    it("records the failure and notifies when the Application's name can't be read", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(
        new BadRequestError({ message: "Unable to connect to gateway, no platform connection details found" })
      );
      ctx.pkiApplicationDAL.findById.mockRejectedValue(new Error("Connection terminated unexpectedly"));

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.auditEvents()).toEqual([
        expect.objectContaining({
          type: EventType.CERT_REVOCATION_FAILED,
          metadata: expect.objectContaining({ applicationId: "app-1", applicationName: null }) as unknown
        })
      ]);
      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledTimes(1);
    });

    it("still notifies, and doesn't throw, when the failure's audit event can't be written", async () => {
      const ctx = buildRevocationService();
      ctx.certificateAuthorityService.revokeCertificate.mockRejectedValue(new Error("AWS PCA timed out"));
      ctx.auditLogService.createAuditLog.mockRejectedValue(new Error("audit log unavailable"));

      await expect(ctx.service.revokeApprovedCertificate(approvedRevocation)).resolves.toBeUndefined();

      expect(ctx.approvalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledTimes(1);
    });

    it("records the CRL warning when the CRL couldn't be rebuilt", async () => {
      const ctx = buildRevocationService({ ca: internalCa });

      await ctx.service.revokeApprovedCertificate(approvedRevocation);

      expect(ctx.storedCertificate().status).toBe(CertStatus.REVOKED);
      expect(ctx.auditEvents()).toContainEqual(
        expect.objectContaining({
          type: EventType.REVOKE_CERT,
          metadata: expect.objectContaining({ crlWarning: expect.stringContaining("CRL") as unknown }) as unknown
        })
      );
    });
  });
});

describe("certificate lookups by serial number", () => {
  const buildLookupService = () => {
    const certificateDAL = {
      findWithFullDetails: vi.fn().mockResolvedValue(undefined),
      findBySerialNumberInOrg: vi.fn().mockResolvedValue(undefined)
    };
    return { service: certificateServiceFactory({ certificateDAL } as unknown as TDeps), certificateDAL };
  };

  it("looks the certificate up only in the caller's organization", async () => {
    const { service, certificateDAL } = buildLookupService();

    await expect(service.getCert({ ...actor, serialNumber: "0a1b2c" })).rejects.toThrow(NotFoundError);
    await expect(service.getCertBody({ ...actor, serialNumber: "0a1b2c" })).rejects.toThrow(NotFoundError);

    expect(certificateDAL.findWithFullDetails).toHaveBeenCalledWith({ serialNumber: "0a1b2c", orgId: "org-1" });
    expect(certificateDAL.findBySerialNumberInOrg).toHaveBeenCalledWith({ orgId: "org-1", serialNumber: "0a1b2c" });
  });
});

describe("certificateService composite ML-DSA certificates", () => {
  const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const combination = COMPOSITE_COMBINATIONS["MLDSA65-ECDSA-P256-SHA512"];

  beforeAll(() => {
    registerPqcAlgorithms();
  });

  const buildCompositeCertificate = async (rawPublicKey: Buffer) => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const certificate = await x509.X509CertificateGenerator.create({
      serialNumber: "0a1b2c",
      subject: "CN=pq.example.com",
      issuer: "CN=pq.example.com",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2026-04-01"),
      publicKey: encodeSpki(combination.oid, rawPublicKey),
      signingKey: keys.privateKey,
      signingAlgorithm: ALG
    });
    return certificate.toString("pem");
  };

  const buildClassicalCertificate = async () => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "0d0e0f",
      name: "CN=web.example.com",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2026-04-01"),
      keys,
      signingAlgorithm: ALG
    });
    return certificate.toString("pem");
  };

  describe("importCert", () => {
    const importTx = { node: "import-tx" } as unknown as Knex;

    const buildCompositeImportService = () => {
      const certificateDAL = {
        transaction: vi.fn().mockImplementation(async (run: (trx: Knex) => Promise<unknown>) => run(importTx)),
        lockSerialNumber: vi.fn().mockResolvedValue(undefined),
        find: vi.fn().mockResolvedValue([]),
        primaryNode: vi.fn().mockReturnValue(undefined),
        create: vi.fn().mockImplementation(async (data: Record<string, unknown>) => ({ ...data, id: "cert-2" }))
      };
      const deps = {
        certificateDAL,
        certificateBodyDAL: { create: vi.fn().mockResolvedValue({}) },
        certificateSecretDAL: { create: vi.fn().mockResolvedValue({}) },
        kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
        kmsKeyService: {
          encryptWithKmsKey: vi.fn().mockResolvedValue(async ({ plainText }: { plainText: Buffer }) => ({
            cipherTextBlob: plainText
          }))
        },
        licenseService: { getPlan: vi.fn().mockResolvedValue({ isLimited: () => false }) },
        usageMeteringService: { emit: vi.fn() },
        projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
        projectPermissionService: {
          getProjectPermission: vi
            .fn()
            .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }))
        }
      } as unknown as TDeps;
      return { service: certificateServiceFactory(deps), certificateDAL };
    };

    it("refuses a composite private key that belongs to another composite key pair", async ({ skip }) => {
      if (!(await verifyPqcOpenSSLAvailability())) skip();
      const { service, certificateDAL } = buildCompositeImportService();
      const certificateKey = await generateCompositeKeyPair(combination);
      const otherKey = await generateCompositeKeyPair(combination);

      await expect(
        service.importCert({
          ...actor,
          projectId: "project-1",
          certificatePem: await buildCompositeCertificate(certificateKey.rawPublicKey),
          privateKeyPem: x509.PemConverter.encode(encodePkcs8(combination.oid, otherKey.rawPrivateKey), "PRIVATE KEY")
        })
      ).rejects.toThrow("Private key does not match certificate");
      expect(certificateDAL.create).not.toHaveBeenCalled();
    });

    it("stores a composite certificate imported with its own private key", async ({ skip }) => {
      if (!(await verifyPqcOpenSSLAvailability())) skip();
      const { service, certificateDAL } = buildCompositeImportService();
      const certificateKey = await generateCompositeKeyPair(combination);

      const result = await service.importCert({
        ...actor,
        projectId: "project-1",
        certificatePem: await buildCompositeCertificate(certificateKey.rawPublicKey),
        privateKeyPem: x509.PemConverter.encode(
          encodePkcs8(combination.oid, certificateKey.rawPrivateKey),
          "PRIVATE KEY"
        )
      });

      expect(result.cert.id).toBe("cert-2");
      expect(certificateDAL.create).toHaveBeenCalledTimes(1);
    });

    it("refuses a composite private key wrapped in a PEM label other than PRIVATE KEY", async ({ skip }) => {
      if (!(await verifyPqcOpenSSLAvailability())) skip();
      const { service, certificateDAL } = buildCompositeImportService();
      const certificateKey = await generateCompositeKeyPair(combination);
      const certificatePem = await buildCompositeCertificate(certificateKey.rawPublicKey);
      const pkcs8 = encodePkcs8(combination.oid, certificateKey.rawPrivateKey);
      const mislabeled = x509.PemConverter.encode(pkcs8, "CERTIFICATE");
      const wellLabeled = x509.PemConverter.encode(pkcs8, "PRIVATE KEY");

      for (const privateKeyPem of [
        mislabeled,
        `-----BEGIN PRIVATE KEY-----\n${mislabeled}`,
        `${wellLabeled}\n${wellLabeled}`,
        `${wellLabeled}\n-----BEGIN PRIVATE KEY-----\nnot-base64\n`
      ]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(
          service.importCert({ ...actor, projectId: "project-1", certificatePem, privateKeyPem })
        ).rejects.toThrow(/one PKCS#8 PEM block/);
      }
      expect(certificateDAL.create).not.toHaveBeenCalled();
    });

    it("refuses a chainless composite leaf certificate whose algorithm identifiers carry parameters", async ({
      skip
    }) => {
      if (!(await verifyPqcOpenSSLAvailability())) skip();
      const { service, certificateDAL } = buildCompositeImportService();
      const certificateKey = await generateCompositeKeyPair(combination);
      const pem = await buildCompositeCertificate(certificateKey.rawPublicKey);
      const asn = AsnConvert.parse(new x509.X509Certificate(pem).rawData, Certificate);
      asn.tbsCertificate.subjectPublicKeyInfo.algorithm = new AlgorithmIdentifier({
        algorithm: combination.oid,
        parameters: new Uint8Array([0x05, 0x00]).buffer
      });
      const pemWithNullParams = new x509.X509Certificate(AsnConvert.serialize(asn)).toString("pem");

      await expect(
        service.importCert({
          ...actor,
          projectId: "project-1",
          certificatePem: pemWithNullParams
        })
      ).rejects.toThrow(BadRequestError);
      expect(certificateDAL.create).not.toHaveBeenCalled();
    });
  });

  describe("getCertPkcs12", () => {
    it("refuses a PKCS#12 export when the certificate chain holds a composite certificate", async () => {
      const certificatePem = await buildClassicalCertificate();
      const chainPem = await buildCompositeCertificate(Buffer.alloc(combination.mlDsa.publicKeyLength + 65, 4));
      const certificateRow = { ...liveCertificate, applicationId: null };
      const deps = {
        certificateDAL: { findById: vi.fn().mockResolvedValue(certificateRow) },
        resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]) },
        projectPermissionService: {
          getProjectPermission: vi
            .fn()
            .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }))
        },
        projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
        certificateBodyDAL: {
          findOne: vi.fn().mockResolvedValue({
            encryptedCertificate: Buffer.from(certificatePem),
            encryptedCertificateChain: Buffer.from(chainPem)
          })
        },
        certificateSecretDAL: {
          findOne: vi.fn().mockResolvedValue({ encryptedPrivateKey: Buffer.from("not-a-real-key") })
        },
        kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
        kmsKeyService: {
          decryptWithKmsKey: vi
            .fn()
            .mockResolvedValue(async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob)
        }
      } as unknown as TDeps;
      const service = certificateServiceFactory(deps);

      await expect(
        service.getCertPkcs12({ ...actor, id: "cert-1", password: "Str0ng-Passw0rd-123!", alias: "web" })
      ).rejects.toThrow(/exports certificates with a composite certificate anywhere in their chain as PEM only/);
    });
  });
});

describe("certificateService.getCertBody read permission", () => {
  it("lets a role that may read certificates by friendly name read the body", async () => {
    const { service, certificateBodyDAL } = buildService(
      Permission.fromRules({
        rules: [{ action: "read", subject: "certificates", conditions: { friendlyName: liveCertificate.friendlyName } }]
      })
    );
    const bodyLookup = vi.fn().mockResolvedValue(undefined);
    Object.assign(certificateBodyDAL, { findOne: bodyLookup });

    await expect(service.getCertBody({ ...actor, id: liveCertificate.id })).rejects.toThrow(
      "Certificate body not found"
    );
    expect(bodyLookup).toHaveBeenCalled();
  });

  it("judges the body read for a role limited to active certificates by the same status bundle export uses", async () => {
    const { service, certificateDAL, certificateBodyDAL } = buildService(
      Permission.fromRules({
        rules: [
          { action: ["read", "read-private-key"], subject: "certificates", conditions: { status: CertStatus.ACTIVE } }
        ]
      })
    );
    Object.assign(certificateBodyDAL, { findOne: vi.fn().mockResolvedValue(undefined) });
    certificateDAL.findById.mockResolvedValue({
      ...liveCertificate,
      status: CertStatus.ACTIVE,
      notAfter: new Date("2020-01-01T00:00:00.000Z")
    });

    await expect(service.getCertBody({ ...actor, id: liveCertificate.id })).rejects.toThrow(
      "Certificate body not found"
    );
    await expect(service.getCertBundle({ ...actor, id: liveCertificate.id })).rejects.toThrow(
      "Certificate body not found"
    );

    certificateDAL.findById.mockResolvedValue({ ...liveCertificate, status: CertStatus.REVOKED });
    await expect(service.getCertBody({ ...actor, id: liveCertificate.id })).rejects.toThrow(PermissionDeniedError);
    await expect(service.getCertBundle({ ...actor, id: liveCertificate.id })).rejects.toThrow(PermissionDeniedError);
  });
});

describe("certificateService.getCert status changes", () => {
  const renewedAt = new Date("2026-11-30T09:00:00.000Z");

  const buildGetCertService = (cert: Record<string, unknown>, requester: Record<string, unknown> | null = null) => {
    const certificateDAL = {
      findWithFullDetails: vi.fn().mockResolvedValue({
        ...liveCertificate,
        isCA: false,
        caName: null,
        profileName: null,
        applicationName: null,
        ...cert
      }),
      findLatestRenewalOf: vi.fn().mockResolvedValue(null),
      findById: vi.fn().mockResolvedValue({ ...liveCertificate, id: "cert-2", createdAt: renewedAt })
    };
    const certificateRequestDAL = { findRequesterOfCertificate: vi.fn().mockResolvedValue(requester) };
    const userDAL = {
      findById: vi.fn().mockResolvedValue({ firstName: "Grace", lastName: "Hopper", email: "grace@example.com" })
    };
    const deps = {
      certificateDAL,
      certificateRequestDAL,
      userDAL,
      machineIdentityService: { findById: vi.fn() },
      projectDAL: { findById: vi.fn().mockResolvedValue({ id: "project-1", orgId: "org-1" }) },
      resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]) },
      projectPermissionService: {
        getProjectPermission: vi
          .fn()
          .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }))
      }
    } as unknown as TDeps;
    return { service: certificateServiceFactory(deps), certificateRequestDAL, userDAL };
  };

  it("returns who revoked the certificate and how, as recorded when it was revoked", async () => {
    const { service } = buildGetCertService({
      status: CertStatus.REVOKED,
      revokedAt: new Date("2026-11-01T00:00:00.000Z"),
      revokedByActorType: ActorType.IDENTITY,
      revokedByActorId: "identity-1",
      revokedByActorName: "terraform-ci",
      revokedVia: CertificateChangeVia.Terraform
    });

    const { cert } = await service.getCert({ id: "cert-1", ...actor });

    expect(cert).toMatchObject({
      revokedByActorType: ActorType.IDENTITY,
      revokedByActorId: "identity-1",
      revokedByActorName: "terraform-ci",
      revokedVia: CertificateChangeVia.Terraform
    });
  });

  it("names who renewed the certificate and how from the request that produced its replacement", async () => {
    const { service, certificateRequestDAL } = buildGetCertService(
      { renewedByCertificateId: "cert-2" },
      {
        requestedByActorType: ActorType.PLATFORM,
        requestedByActorId: null,
        requestedByActorName: null,
        requestedVia: CertificateChangeVia.AutoRenewal,
        enrollmentType: "api"
      }
    );

    const { cert } = await service.getCert({ id: "cert-1", ...actor });

    expect(certificateRequestDAL.findRequesterOfCertificate).toHaveBeenCalledWith("cert-2");
    expect(cert).toMatchObject({
      renewedAt,
      renewedByActorType: ActorType.PLATFORM,
      renewedByActorId: null,
      renewedByActorName: null,
      renewedVia: CertificateChangeVia.AutoRenewal
    });
  });

  it.each([
    ["an enrollment protocol", "est", CertificateChangeVia.Est],
    ["the API", "api", null]
  ])(
    "for a renewal requested through %s before requesters were recorded, says only what the request shows",
    async (_label, enrollmentType, via) => {
      const { service } = buildGetCertService(
        { renewedByCertificateId: "cert-2" },
        {
          requestedByActorType: null,
          requestedByActorId: null,
          requestedByActorName: null,
          requestedVia: null,
          enrollmentType
        }
      );

      const { cert } = await service.getCert({ id: "cert-1", ...actor });

      expect(cert).toMatchObject({ renewedAt, renewedByActorType: null, renewedByActorName: null, renewedVia: via });
    }
  );

  it("leaves the renewal fields empty for a certificate that hasn't been renewed", async () => {
    const { service, certificateRequestDAL } = buildGetCertService({ renewedByCertificateId: null });

    const { cert } = await service.getCert({ id: "cert-1", ...actor });

    expect(certificateRequestDAL.findRequesterOfCertificate).not.toHaveBeenCalled();
    expect(cert).toMatchObject({ renewedAt: null, renewedByActorType: null, renewedVia: null });
  });

  it("names the deleter as they were when they deleted it, and looks the name up only for older deletions", async () => {
    const deletion = {
      deletedAt,
      deletedByActorType: ActorType.USER,
      deletedByActorId: "user-2",
      deletedVia: CertificateChangeVia.Api
    };
    const recorded = buildGetCertService({ ...deletion, deletedByActorName: "Ada Lovelace" });
    const older = buildGetCertService({ ...deletion, deletedByActorName: null, deletedVia: null });

    const { cert: recordedCert } = await recorded.service.getCert({ id: "cert-1", includeDeleted: true, ...actor });
    const { cert: olderCert } = await older.service.getCert({ id: "cert-1", includeDeleted: true, ...actor });

    expect(recordedCert).toMatchObject({ deletedByActorName: "Ada Lovelace", deletedVia: CertificateChangeVia.Api });
    expect(recorded.userDAL.findById).not.toHaveBeenCalled();
    expect(olderCert).toMatchObject({ deletedByActorName: "Grace Hopper", deletedVia: null });
  });

  it("doesn't read the current name for a recent deletion whose name couldn't be read when it was deleted", async () => {
    const { service, userDAL } = buildGetCertService({
      deletedAt,
      deletedByActorType: ActorType.USER,
      deletedByActorId: "user-2",
      deletedByActorName: null,
      deletedVia: CertificateChangeVia.Api
    });

    const { cert } = await service.getCert({ id: "cert-1", includeDeleted: true, ...actor });

    expect(cert).toMatchObject({ deletedByActorName: null, deletedVia: CertificateChangeVia.Api });
    expect(userDAL.findById).not.toHaveBeenCalled();
  });
});
