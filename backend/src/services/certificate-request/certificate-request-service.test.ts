/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { createMongoAbility } from "@casl/ability";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { CertificateChangeVia } from "@app/services/certificate-common/certificate-change-attribution";
import {
  CaOperationFailureStage,
  CertificateIssuanceOperation
} from "@app/services/certificate-common/certificate-constants";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { TCertificateServiceFactory } from "@app/services/certificate/certificate-service";

import { TCertificateRequestDALFactory } from "./certificate-request-dal";
import { certificateRequestServiceFactory, TCertificateRequestServiceFactory } from "./certificate-request-service";
import { CertificateRequestStatus } from "./certificate-request-types";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

describe("CertificateRequestService", () => {
  let service: TCertificateRequestServiceFactory;

  const mockCertificateRequestDAL: Pick<
    TCertificateRequestDALFactory,
    | "create"
    | "findById"
    | "findByIdWithCertificate"
    | "transitionFromPending"
    | "attachCertificate"
    | "attachCertificateIfUnlinked"
  > = {
    create: vi.fn() as any,
    findById: vi.fn() as any,
    findByIdWithCertificate: vi.fn() as any,
    transitionFromPending: vi.fn() as any,
    attachCertificate: vi.fn() as any,
    attachCertificateIfUnlinked: vi.fn() as any
  };

  const mockCertificateDAL: Pick<TCertificateDALFactory, "findById" | "primaryNode"> = {
    findById: vi.fn() as any,
    primaryNode: vi.fn().mockReturnValue("primary") as any
  };

  const mockCertificateService: Pick<TCertificateServiceFactory, "getCertBody" | "getCertPrivateKey"> = {
    getCertBody: vi.fn() as any,
    getCertPrivateKey: vi.fn() as any
  };

  const mockProjectPermissionService = { getProjectPermission: vi.fn() };
  const mockCertManagerDomain = { getApplicationPermission: vi.fn() };

  const ACTOR = {
    principal: { type: ActorType.USER, id: "550e8400-e29b-41d4-a716-446655440001", authMethod: AuthMethod.EMAIL },
    org: { id: "550e8400-e29b-41d4-a716-446655440002" }
  } as unknown as TActorContext;

  const asPermission = ({ permission }: { permission: { rules: unknown[] } }) =>
    Permission.fromRules({ rules: permission.rules as never });

  const mockQueueService = {
    stopJobById: vi.fn(),
    cancelActiveJob: vi.fn().mockReturnValue(true)
  };
  const mockUserDAL = { findById: vi.fn() };
  const mockMachineIdentityService = { findById: vi.fn() };
  const mockCertificateProfileDAL = { findById: vi.fn() };
  const mockCertificateAuthorityDAL = { findById: vi.fn(), findByIdWithAssociatedCa: vi.fn() };
  const mockAuditLogService = { createCollapsedAuditLog: vi.fn(), createAuditLog: vi.fn() };
  const mockDigicertFns = { cancelPendingRequest: vi.fn() };
  const mockZerosslFns = { cancelPendingRequest: vi.fn() };
  const mockPkiApplicationDAL = { findById: vi.fn() };
  const mockApprovalRequestDAL = { findById: vi.fn() };
  const mockApprovalPolicyDAL = { findById: vi.fn(), primaryNode: vi.fn().mockReturnValue("primary") };
  const mockApprovalLifecycleService = { notifyApprovedActionFailed: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mockPkiApplicationDAL.findById.mockResolvedValue(undefined);
    mockQueueService.cancelActiveJob.mockReturnValue(true);
    (mockCertificateDAL.primaryNode as any).mockReturnValue("primary");
    mockApprovalPolicyDAL.primaryNode.mockReturnValue("primary");
    mockPkiApplicationDAL.findById.mockResolvedValue(undefined);
    service = certificateRequestServiceFactory({
      certificateRequestDAL: mockCertificateRequestDAL as TCertificateRequestDALFactory,
      certificateDAL: mockCertificateDAL,
      pkiApplicationDAL: mockPkiApplicationDAL as never,
      certificateService: mockCertificateService,
      projectPermissionService: mockProjectPermissionService as never,
      applicationPermissionService: mockCertManagerDomain as never,
      resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]), insertMany: vi.fn() },
      queueService: mockQueueService as any,
      userDAL: mockUserDAL as any,
      machineIdentityService: mockMachineIdentityService as any,
      certificateProfileDAL: mockCertificateProfileDAL as any,
      certificateAuthorityDAL: mockCertificateAuthorityDAL as any,
      auditLogService: mockAuditLogService,
      digicertFns: mockDigicertFns,
      zerosslFns: mockZerosslFns,
      approvalRequestDAL: mockApprovalRequestDAL as never,
      approvalPolicyDAL: mockApprovalPolicyDAL as never,
      approvalLifecycleService: mockApprovalLifecycleService
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe("createCertificateRequest", () => {
    const mockCreateData = {
      actor: ACTOR,
      projectId: "550e8400-e29b-41d4-a716-446655440003",
      profileId: "550e8400-e29b-41d4-a716-446655440004",
      commonName: "test.example.com",
      status: CertificateRequestStatus.PENDING
    };

    it("should create certificate request successfully", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateProfileActions.IssueCert,
            subject: ProjectPermissionSub.CertificateProfiles
          }
        ])
      };
      const mockCreatedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440005",
        status: CertificateRequestStatus.PENDING,
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        profileId: "550e8400-e29b-41d4-a716-446655440004",
        commonName: "test.example.com"
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.create as any).mockResolvedValue(mockCreatedRequest);

      const result = await service.createCertificateRequest(mockCreateData);

      expect(mockProjectPermissionService.getProjectPermission).toHaveBeenCalledWith({
        actor: ACTOR,
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        type: ProjectType.CertificateManager
      });
      expect(mockCertificateRequestDAL.create).toHaveBeenCalledWith(
        expect.objectContaining({
          acmeOrderId: undefined,
          altNames: null,
          status: CertificateRequestStatus.PENDING,
          projectId: "550e8400-e29b-41d4-a716-446655440003",
          profileId: "550e8400-e29b-41d4-a716-446655440004",
          commonName: "test.example.com"
        }),
        undefined
      );
      expect(result).toEqual(mockCreatedRequest);
    });

    it("should throw PermissionDeniedError when user lacks permission", async () => {
      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(Permission.none());

      await expect(service.createCertificateRequest(mockCreateData)).rejects.toThrow(PermissionDeniedError);
    });

    it("leaves enrollment and internal callers to the service that authorized them", async () => {
      (mockCertificateRequestDAL.create as any).mockResolvedValue({ id: "550e8400-e29b-41d4-a716-446655440005" });
      const { actor: _actor, ...requestData } = mockCreateData;

      await service.createCertificateRequest({
        ...requestData,
        enrollment: { type: ActorType.SCEP_ACCOUNT, id: requestData.profileId, orgId: "org-1" }
      });
      await service.createCertificateRequest({ ...requestData, internal: true });

      expect(mockProjectPermissionService.getProjectPermission).not.toHaveBeenCalled();
      expect(mockCertificateRequestDAL.create).toHaveBeenCalledTimes(2);
    });

    it.each(["venafiTpp", "awsPca", "azureAdCs", "gcpCas", "digicert", "digicertDcv", "godaddy"])(
      "refuses metadata carrying %s order state, which only the issuance queue may write",
      async (key) => {
        const { actor: _actor, ...requestData } = mockCreateData;

        await expect(
          service.createCertificateRequest({
            ...requestData,
            internal: true,
            metadata: JSON.stringify({ [key]: { waitStartedAt: "9999-12-31T23:59:59.999Z" } })
          })
        ).rejects.toThrow("metadata can't hold certificate authority order state");

        expect(mockCertificateRequestDAL.create).not.toHaveBeenCalled();
      }
    );

    it("keeps a plain-text note in metadata", async () => {
      (mockCertificateRequestDAL.create as any).mockResolvedValue({ id: "550e8400-e29b-41d4-a716-446655440005" });
      const { actor: _actor, ...requestData } = mockCreateData;

      await service.createCertificateRequest({
        ...requestData,
        internal: true,
        metadata: "Renewed from certificate ID: 550e8400-e29b-41d4-a716-446655440006"
      });

      expect(mockCertificateRequestDAL.create).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: "Renewed from certificate ID: 550e8400-e29b-41d4-a716-446655440006" }),
        undefined
      );
    });

    it("records who asked for the certificate when the caller says", async () => {
      (mockCertificateRequestDAL.create as any).mockResolvedValue({ id: "550e8400-e29b-41d4-a716-446655440005" });
      const { actor: _actor, ...requestData } = mockCreateData;

      await service.createCertificateRequest({
        ...requestData,
        internal: true,
        requestedBy: {
          actorType: ActorType.USER,
          actorId: "550e8400-e29b-41d4-a716-446655440001",
          actorName: "Ada Lovelace",
          via: CertificateChangeVia.Ui
        }
      });
      await service.createCertificateRequest({ ...requestData, internal: true });

      expect(mockCertificateRequestDAL.create).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          requestedByActorType: ActorType.USER,
          requestedByActorId: "550e8400-e29b-41d4-a716-446655440001",
          requestedByActorName: "Ada Lovelace",
          requestedVia: CertificateChangeVia.Ui
        }),
        undefined
      );
      expect(mockCertificateRequestDAL.create).toHaveBeenNthCalledWith(
        2,
        expect.not.objectContaining({ requestedVia: expect.anything() as unknown }),
        undefined
      );
    });
  });

  describe("getCertificateRequest", () => {
    const mockGetData = {
      actor: ACTOR,
      projectId: "550e8400-e29b-41d4-a716-446655440003",
      certificateRequestId: "550e8400-e29b-41d4-a716-446655440005"
    };

    it("should get certificate request successfully", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };
      const mockRequest = {
        id: "550e8400-e29b-41d4-a716-446655440005",
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        status: CertificateRequestStatus.PENDING
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findById as any).mockResolvedValue(mockRequest);

      const result = await service.getCertificateRequest(mockGetData);

      expect(mockProjectPermissionService.getProjectPermission).toHaveBeenCalledWith({
        actor: ACTOR,
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        type: ProjectType.CertificateManager
      });
      expect(mockCertificateRequestDAL.findById).toHaveBeenCalledWith("550e8400-e29b-41d4-a716-446655440005");
      expect(result).toEqual(mockRequest);
    });

    it("should throw NotFoundError when certificate request does not exist", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findById as any).mockResolvedValue(null);

      await expect(service.getCertificateRequest(mockGetData)).rejects.toThrow(NotFoundError);
    });

    it("should throw BadRequestError when certificate request belongs to different project", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };
      const mockRequest = {
        id: "550e8400-e29b-41d4-a716-446655440005",
        projectId: "550e8400-e29b-41d4-a716-446655440099",
        status: CertificateRequestStatus.PENDING
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findById as any).mockResolvedValue(mockRequest);

      await expect(service.getCertificateRequest(mockGetData)).rejects.toThrow(NotFoundError);
    });
  });

  describe("getCertificateFromRequest", () => {
    const mockGetData = {
      actor: ACTOR,
      projectId: "550e8400-e29b-41d4-a716-446655440003",
      certificateRequestId: "550e8400-e29b-41d4-a716-446655440005"
    };

    it("should get certificate from request successfully when certificate is attached", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          },
          {
            action: ProjectPermissionCertificateActions.ReadPrivateKey,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };
      const mockCertificate = {
        id: "550e8400-e29b-41d4-a716-446655440006",
        serialNumber: "123456",
        commonName: "test.example.com"
      };
      const mockRequestWithCert = {
        id: "550e8400-e29b-41d4-a716-446655440005",
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        status: CertificateRequestStatus.ISSUED,
        certificate: mockCertificate,
        errorMessage: null,
        profileName: null,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      const mockCertBody = {
        certificate: "-----BEGIN CERTIFICATE-----\nMOCK_CERT_PEM\n-----END CERTIFICATE-----",
        certificateChain: "-----BEGIN CERTIFICATE-----\nMOCK_CA_PEM\n-----END CERTIFICATE-----"
      };
      const mockPrivateKey = {
        certPrivateKey: "-----BEGIN PRIVATE KEY-----\nMOCK_KEY_PEM\n-----END PRIVATE KEY-----"
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findByIdWithCertificate as any).mockResolvedValue(mockRequestWithCert);
      (mockCertificateService.getCertBody as any).mockResolvedValue(mockCertBody);
      (mockCertificateService.getCertPrivateKey as any).mockResolvedValue(mockPrivateKey);

      const { certificateRequest, projectId } = await service.getCertificateFromRequest(mockGetData);

      expect(mockCertificateRequestDAL.findByIdWithCertificate).toHaveBeenCalledWith(
        "550e8400-e29b-41d4-a716-446655440005"
      );
      expect(mockCertificateService.getCertBody).toHaveBeenCalledWith({
        id: "550e8400-e29b-41d4-a716-446655440006",
        actor: ACTOR
      });
      expect(mockCertificateService.getCertPrivateKey).toHaveBeenCalledWith({
        id: "550e8400-e29b-41d4-a716-446655440006",
        actor: ACTOR
      });
      expect(certificateRequest).toEqual({
        status: CertificateRequestStatus.ISSUED,
        certificateId: "550e8400-e29b-41d4-a716-446655440006",
        certificate: "-----BEGIN CERTIFICATE-----\nMOCK_CERT_PEM\n-----END CERTIFICATE-----",
        certificateChain: "-----BEGIN CERTIFICATE-----\nMOCK_CA_PEM\n-----END CERTIFICATE-----",
        privateKey: "-----BEGIN PRIVATE KEY-----\nMOCK_KEY_PEM\n-----END PRIVATE KEY-----",
        serialNumber: "123456",
        errorMessage: null,
        pendingMessage: null,
        commonName: null,
        organization: null,
        organizationalUnit: null,
        country: null,
        state: null,
        locality: null,
        domainComponents: null,
        basicConstraints: undefined,
        customExtensions: null,
        metadata: [],
        applicationId: null,
        applicationName: null,
        profileName: null,
        createdAt: mockRequestWithCert.createdAt,
        updatedAt: mockRequestWithCert.updatedAt
      });
      expect(projectId).toEqual("550e8400-e29b-41d4-a716-446655440003");
    });

    it("returns the deleted certificate's id and serial number but no certificate body", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };
      const mockRequestWithDeletedCert = {
        id: "550e8400-e29b-41d4-a716-446655440008",
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        status: CertificateRequestStatus.ISSUED,
        certificate: {
          id: "550e8400-e29b-41d4-a716-446655440009",
          serialNumber: "0a1b2c",
          deletedAt: new Date("2026-10-20T14:38:27.000Z")
        },
        errorMessage: null,
        profileName: null,
        createdAt: new Date(),
        updatedAt: new Date()
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findByIdWithCertificate as any).mockResolvedValue(mockRequestWithDeletedCert);

      const { certificateRequest } = await service.getCertificateFromRequest(mockGetData);

      expect(certificateRequest).toMatchObject({
        status: CertificateRequestStatus.ISSUED,
        certificateId: "550e8400-e29b-41d4-a716-446655440009",
        serialNumber: "0a1b2c",
        certificate: null,
        privateKey: null
      });
      expect(mockCertificateService.getCertBody).not.toHaveBeenCalled();
    });

    it("should get certificate from request successfully when no certificate is attached", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };
      const mockRequestWithoutCert = {
        id: "550e8400-e29b-41d4-a716-446655440007",
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        status: CertificateRequestStatus.PENDING,
        certificate: null,
        applicationId: "550e8400-e29b-41d4-a716-446655440300",
        errorMessage: null,
        profileName: "web-servers",
        createdAt: new Date(),
        updatedAt: new Date()
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findByIdWithCertificate as any).mockResolvedValue(mockRequestWithoutCert);
      mockPkiApplicationDAL.findById.mockResolvedValue({
        id: mockRequestWithoutCert.applicationId,
        name: "payments-api"
      });

      const { certificateRequest, projectId } = await service.getCertificateFromRequest(mockGetData);

      expect(certificateRequest).toEqual({
        status: CertificateRequestStatus.PENDING,
        certificateId: null,
        certificate: null,
        certificateChain: null,
        privateKey: null,
        serialNumber: null,
        certificateDeletedAt: null,
        errorMessage: null,
        pendingMessage: null,
        commonName: null,
        organization: null,
        organizationalUnit: null,
        country: null,
        state: null,
        locality: null,
        domainComponents: null,
        basicConstraints: undefined,
        customExtensions: null,
        metadata: [],
        applicationId: mockRequestWithoutCert.applicationId,
        applicationName: "payments-api",
        profileName: "web-servers",
        createdAt: mockRequestWithoutCert.createdAt,
        updatedAt: mockRequestWithoutCert.updatedAt
      });
      expect(projectId).toEqual("550e8400-e29b-41d4-a716-446655440003");
    });

    it("should get certificate from request successfully when user lacks private key permission", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };
      const mockCertificate = {
        id: "550e8400-e29b-41d4-a716-446655440008",
        serialNumber: "123456",
        commonName: "test.example.com"
      };
      const mockRequestWithCert = {
        id: "550e8400-e29b-41d4-a716-446655440005",
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        status: CertificateRequestStatus.ISSUED,
        certificate: mockCertificate,
        errorMessage: null,
        profileName: null,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      const mockCertBody = {
        certificate: "-----BEGIN CERTIFICATE-----\nMOCK_CERT_PEM\n-----END CERTIFICATE-----"
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findByIdWithCertificate as any).mockResolvedValue(mockRequestWithCert);
      (mockCertificateService.getCertBody as any).mockResolvedValue(mockCertBody);

      const { certificateRequest, projectId } = await service.getCertificateFromRequest(mockGetData);

      expect(mockCertificateRequestDAL.findByIdWithCertificate).toHaveBeenCalledWith(
        "550e8400-e29b-41d4-a716-446655440005"
      );
      expect(mockCertificateService.getCertBody).toHaveBeenCalledWith({
        id: "550e8400-e29b-41d4-a716-446655440008",
        actor: ACTOR
      });
      expect(mockCertificateService.getCertPrivateKey).not.toHaveBeenCalled();
      expect(certificateRequest).toEqual({
        status: CertificateRequestStatus.ISSUED,
        certificateId: "550e8400-e29b-41d4-a716-446655440008",
        certificate: "-----BEGIN CERTIFICATE-----\nMOCK_CERT_PEM\n-----END CERTIFICATE-----",
        certificateChain: null,
        privateKey: null,
        serialNumber: "123456",
        errorMessage: null,
        pendingMessage: null,
        commonName: null,
        organization: null,
        organizationalUnit: null,
        country: null,
        state: null,
        locality: null,
        domainComponents: null,
        basicConstraints: undefined,
        customExtensions: null,
        metadata: [],
        applicationId: null,
        applicationName: null,
        profileName: null,
        createdAt: mockRequestWithCert.createdAt,
        updatedAt: mockRequestWithCert.updatedAt
      });
      expect(projectId).toEqual("550e8400-e29b-41d4-a716-446655440003");
    });

    it("should get certificate from request successfully when user has private key permission but key retrieval fails", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          },
          {
            action: ProjectPermissionCertificateActions.ReadPrivateKey,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };
      const mockCertificate = {
        id: "550e8400-e29b-41d4-a716-446655440009",
        serialNumber: "123456",
        commonName: "test.example.com"
      };
      const mockRequestWithCert = {
        id: "550e8400-e29b-41d4-a716-446655440005",
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        status: CertificateRequestStatus.ISSUED,
        certificate: mockCertificate,
        errorMessage: null,
        profileName: null,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      const mockCertBody = {
        certificate: "-----BEGIN CERTIFICATE-----\nMOCK_CERT_PEM\n-----END CERTIFICATE-----"
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findByIdWithCertificate as any).mockResolvedValue(mockRequestWithCert);
      (mockCertificateService.getCertBody as any).mockResolvedValue(mockCertBody);
      (mockCertificateService.getCertPrivateKey as any).mockRejectedValue(new Error("Private key not found"));

      const { certificateRequest, projectId } = await service.getCertificateFromRequest(mockGetData);

      expect(mockCertificateRequestDAL.findByIdWithCertificate).toHaveBeenCalledWith(
        "550e8400-e29b-41d4-a716-446655440005"
      );
      expect(mockCertificateService.getCertBody).toHaveBeenCalledWith({
        id: "550e8400-e29b-41d4-a716-446655440009",
        actor: ACTOR
      });
      expect(mockCertificateService.getCertPrivateKey).toHaveBeenCalledWith({
        id: "550e8400-e29b-41d4-a716-446655440009",
        actor: ACTOR
      });
      expect(certificateRequest).toEqual({
        status: CertificateRequestStatus.ISSUED,
        certificateId: "550e8400-e29b-41d4-a716-446655440009",
        certificate: "-----BEGIN CERTIFICATE-----\nMOCK_CERT_PEM\n-----END CERTIFICATE-----",
        certificateChain: null,
        privateKey: null,
        serialNumber: "123456",
        errorMessage: null,
        pendingMessage: null,
        commonName: null,
        organization: null,
        organizationalUnit: null,
        country: null,
        state: null,
        locality: null,
        domainComponents: null,
        basicConstraints: undefined,
        customExtensions: null,
        metadata: [],
        applicationId: null,
        applicationName: null,
        profileName: null,
        createdAt: mockRequestWithCert.createdAt,
        updatedAt: mockRequestWithCert.updatedAt
      });
      expect(projectId).toEqual("550e8400-e29b-41d4-a716-446655440003");
    });

    it("should get certificate from request with error message when failed", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };
      const mockFailedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440010",
        projectId: "550e8400-e29b-41d4-a716-446655440003",
        status: CertificateRequestStatus.FAILED,
        certificate: null,
        errorMessage: "Certificate issuance failed",
        profileName: null,
        createdAt: new Date(),
        updatedAt: new Date()
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findByIdWithCertificate as any).mockResolvedValue(mockFailedRequest);

      const { certificateRequest, projectId } = await service.getCertificateFromRequest(mockGetData);

      expect(certificateRequest).toEqual({
        status: CertificateRequestStatus.FAILED,
        certificate: null,
        certificateChain: null,
        certificateId: null,
        privateKey: null,
        serialNumber: null,
        certificateDeletedAt: null,
        errorMessage: "Certificate issuance failed",
        pendingMessage: null,
        commonName: null,
        organization: null,
        organizationalUnit: null,
        country: null,
        state: null,
        locality: null,
        domainComponents: null,
        basicConstraints: undefined,
        customExtensions: null,
        metadata: [],
        applicationId: null,
        applicationName: null,
        profileName: null,
        createdAt: mockFailedRequest.createdAt,
        updatedAt: mockFailedRequest.updatedAt
      });
      expect(projectId).toEqual("550e8400-e29b-41d4-a716-446655440003");
    });

    it("should throw NotFoundError when certificate request does not exist", async () => {
      const mockPermission = {
        permission: createMongoAbility<ProjectPermissionSet>([
          {
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates
          }
        ])
      };

      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(asPermission(mockPermission));
      (mockCertificateRequestDAL.findByIdWithCertificate as any).mockResolvedValue(null);

      await expect(service.getCertificateFromRequest(mockGetData)).rejects.toThrow(NotFoundError);
    });
  });

  describe("updateCertificateRequestStatus", () => {
    it("should update certificate request status successfully", async () => {
      const mockRequest = {
        id: "550e8400-e29b-41d4-a716-446655440011",
        status: CertificateRequestStatus.PENDING
      };
      const mockUpdatedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440011",
        status: CertificateRequestStatus.ISSUED
      };

      (mockCertificateRequestDAL.findById as any).mockResolvedValue(mockRequest);
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(mockUpdatedRequest);

      const result = await service.updateCertificateRequestStatus({
        certificateRequestId: "550e8400-e29b-41d4-a716-446655440011",
        status: CertificateRequestStatus.ISSUED
      });

      expect(mockCertificateRequestDAL.findById).toHaveBeenCalledWith("550e8400-e29b-41d4-a716-446655440011");
      expect(mockCertificateRequestDAL.transitionFromPending).toHaveBeenCalledWith(
        "550e8400-e29b-41d4-a716-446655440011",
        CertificateRequestStatus.ISSUED,
        undefined
      );
      expect(result).toEqual(mockUpdatedRequest);
    });

    it("should update certificate request status with error message", async () => {
      const mockRequest = {
        id: "550e8400-e29b-41d4-a716-446655440012",
        status: CertificateRequestStatus.PENDING
      };
      const mockUpdatedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440012",
        status: CertificateRequestStatus.FAILED
      };

      (mockCertificateRequestDAL.findById as any).mockResolvedValue(mockRequest);
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(mockUpdatedRequest);

      const result = await service.updateCertificateRequestStatus({
        certificateRequestId: "550e8400-e29b-41d4-a716-446655440012",
        status: CertificateRequestStatus.FAILED,
        errorMessage: "Certificate issuance failed"
      });

      expect(mockCertificateRequestDAL.transitionFromPending).toHaveBeenCalledWith(
        "550e8400-e29b-41d4-a716-446655440012",
        CertificateRequestStatus.FAILED,
        "Certificate issuance failed"
      );
      expect(result).toEqual(mockUpdatedRequest);
    });

    it("should throw NotFoundError when certificate request does not exist", async () => {
      (mockCertificateRequestDAL.findById as any).mockResolvedValue(null);

      await expect(
        service.updateCertificateRequestStatus({
          certificateRequestId: "550e8400-e29b-41d4-a716-446655440013",
          status: CertificateRequestStatus.ISSUED
        })
      ).rejects.toThrow(NotFoundError);
    });

    it("records a certificate-issuance-failed event when the request moves to failed", async () => {
      const failedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440014",
        projectId: "project-1",
        status: CertificateRequestStatus.FAILED,
        errorMessage: "Certificate issuance failed: DigiCert rejected the order",
        enrollmentType: EnrollmentType.API,
        profileId: "profile-1",
        caId: "ca-1",
        commonName: "app.example.com"
      };
      (mockCertificateRequestDAL.findById as any).mockResolvedValue({ ...failedRequest, status: "pending" });
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(failedRequest);
      mockCertificateProfileDAL.findById.mockResolvedValue({ id: "profile-1", slug: "public-web" });
      mockCertificateAuthorityDAL.findById.mockResolvedValue({ id: "ca-1", name: "digicert-ca" });

      await service.updateCertificateRequestStatus({
        certificateRequestId: failedRequest.id,
        status: CertificateRequestStatus.FAILED,
        errorMessage: failedRequest.errorMessage,
        operation: CertificateIssuanceOperation.RENEW,
        originalCertificateId: "cert-0"
      });

      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "project-1",
          actor: { type: ActorType.PLATFORM, metadata: {} },
          event: {
            type: EventType.CERTIFICATE_ISSUANCE_FAILED,
            metadata: {
              operation: CertificateIssuanceOperation.RENEW,
              enrollmentType: EnrollmentType.API,
              certificateRequestId: failedRequest.id,
              certificateProfileId: "profile-1",
              profileName: "public-web",
              caId: "ca-1",
              caName: "digicert-ca",
              commonName: "app.example.com",
              originalCertificateId: "cert-0",
              errorName: "Error",
              error: "Certificate issuance failed: DigiCert rejected the order"
            }
          }
        })
      );
    });

    it("records nothing when the request had already left pending", async () => {
      (mockCertificateRequestDAL.findById as any).mockResolvedValue({
        id: "r",
        status: CertificateRequestStatus.FAILED
      });
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(null);

      await service.updateCertificateRequestStatus({
        certificateRequestId: "550e8400-e29b-41d4-a716-446655440015",
        status: CertificateRequestStatus.FAILED,
        errorMessage: "late failure"
      });

      expect(mockAuditLogService.createCollapsedAuditLog).not.toHaveBeenCalled();
    });

    it.each([
      { caType: CaType.DIGICERT, csr: null, expected: CertificateIssuanceOperation.ORDER },
      { caType: undefined, csr: "csr-pem", expected: CertificateIssuanceOperation.SIGN },
      { caType: undefined, csr: null, expected: CertificateIssuanceOperation.ISSUE }
    ])("derives $expected from the request when no operation is given", async ({ caType, csr, expected }) => {
      const failedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440016",
        projectId: "project-1",
        status: CertificateRequestStatus.FAILED,
        errorMessage: "boom",
        caId: "ca-1",
        commonName: "app.example.com",
        csr
      };
      (mockCertificateRequestDAL.findById as any).mockResolvedValue({ ...failedRequest, status: "pending" });
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(failedRequest);
      mockCertificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
        id: "ca-1",
        externalCa: caType ? { type: caType } : undefined
      });
      mockCertificateAuthorityDAL.findById.mockResolvedValue({ id: "ca-1", name: "ca" });

      await service.updateCertificateRequestStatus({
        certificateRequestId: failedRequest.id,
        status: CertificateRequestStatus.FAILED,
        errorMessage: "boom",
        error: new TypeError("socket hang up")
      });

      expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            metadata: expect.objectContaining({ operation: expected, errorName: "TypeError", error: "socket hang up" })
          })
        })
      );
    });

    describe("for a request that was approved", () => {
      const approvalRequest = {
        id: "approval-1",
        type: "cert-request",
        policyId: "policy-1",
        status: "approved",
        requesterName: "Dana Approver",
        requesterEmail: "dana@example.com",
        requestData: { requestData: { certificateRequestId: "req-1", renewal: { certificateId: "cert-0" } } }
      };
      const notifiedRequest = { id: "approval-1", type: "cert-request" };
      const failedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440017",
        projectId: "project-1",
        status: CertificateRequestStatus.FAILED,
        errorMessage: "DigiCert order expired",
        caId: "ca-1",
        commonName: "app.example.com",
        approvalRequestId: "approval-1"
      };

      beforeEach(() => {
        (mockCertificateRequestDAL.findById as any).mockResolvedValue({ ...failedRequest, status: "pending" });
        (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(failedRequest);
        mockCertificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
          id: "ca-1",
          name: "digicert-ca",
          externalCa: { type: CaType.DIGICERT }
        });
        mockApprovalRequestDAL.findById.mockResolvedValue(approvalRequest);
        mockApprovalPolicyDAL.findById.mockResolvedValue({ id: "policy-1", name: "prod renewals" });
      });

      it("names the approval request's policy and requester in the failure event", async () => {
        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: failedRequest.errorMessage,
          operation: CertificateIssuanceOperation.RENEW
        });

        expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: expect.objectContaining({
              metadata: expect.objectContaining({
                approvalRequestId: "approval-1",
                approvalPolicyName: "prod renewals",
                requesterName: "Dana Approver",
                requesterEmail: "dana@example.com"
              })
            })
          })
        );
      });

      it("tells the requester and approvers when a background job fails an approved renewal", async () => {
        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: failedRequest.errorMessage,
          operation: CertificateIssuanceOperation.RENEW
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
          notifiedRequest,
          "Renewing the certificate at CA 'digicert-ca' (DigiCert CertCentral) failed: DigiCert order expired."
        );
      });

      it("tells the requester and approvers while a replica still shows the approval request pending", async () => {
        mockApprovalRequestDAL.findById.mockImplementation(async (_id: string, tx?: unknown) =>
          tx === "primary" ? approvalRequest : { ...approvalRequest, status: "pending" }
        );

        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: failedRequest.errorMessage,
          operation: CertificateIssuanceOperation.RENEW
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
          notifiedRequest,
          "Renewing the certificate at CA 'digicert-ca' (DigiCert CertCentral) failed: DigiCert order expired."
        );
      });

      it("uses the CA's own message instead of the job's prefixed reason", async () => {
        const caMessage = "A certificate template is required to issue through Active Directory Certificate Service";
        mockCertificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
          id: "ca-1",
          name: "e2e-adcs-ca",
          externalCa: { type: CaType.ADCS }
        });
        (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue({
          ...failedRequest,
          errorMessage: `Certificate issuance failed: ${caMessage}`
        });

        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: `Certificate issuance failed: ${caMessage}`,
          error: new BadRequestError({ message: caMessage })
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
          notifiedRequest,
          `Renewing the certificate at CA 'e2e-adcs-ca' (Microsoft ADCS) failed: ${caMessage}.`
        );
      });

      it("still notifies, without the policy name, when the policy can't be read", async () => {
        mockApprovalPolicyDAL.findById.mockRejectedValue(new Error("connection reset"));

        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: failedRequest.errorMessage
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalled();
        expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: expect.objectContaining({
              metadata: expect.objectContaining({ approvalRequestId: "approval-1", requesterName: "Dana Approver" })
            })
          })
        );
      });

      it("keeps the approval request ID in the failure event when the approval request can't be read", async () => {
        mockApprovalRequestDAL.findById.mockRejectedValue(new Error("connection reset"));

        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: failedRequest.errorMessage
        });

        expect(mockAuditLogService.createCollapsedAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: expect.objectContaining({ metadata: expect.objectContaining({ approvalRequestId: "approval-1" }) })
          })
        );
      });

      it("words the notice for an approved issuance", async () => {
        mockApprovalRequestDAL.findById.mockResolvedValue({
          ...approvalRequest,
          requestData: { requestData: { certificateRequestId: "req-1" } }
        });

        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: failedRequest.errorMessage
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
          expect.objectContaining({ id: "approval-1" }),
          "Issuing the certificate at CA 'digicert-ca' (DigiCert CertCentral) failed: DigiCert order expired."
        );
      });

      it("sends no notice when the request had already left pending", async () => {
        (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(null);

        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: failedRequest.errorMessage
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
      });

      it("sends no notice while the approval request isn't approved", async () => {
        mockApprovalRequestDAL.findById.mockResolvedValue({ ...approvalRequest, status: "pending" });

        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          errorMessage: failedRequest.errorMessage
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
      });

      it("says the failure was unexpected when the job stored no reason and no CA is known", async () => {
        (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue({
          ...failedRequest,
          caId: null,
          errorMessage: null
        });

        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
          notifiedRequest,
          "An unexpected error stopped the certificate from being renewed."
        );
      });

      it("says the CA issued the certificate when linking it to the request failed", async () => {
        await service.updateCertificateRequestStatus({
          certificateRequestId: failedRequest.id,
          status: CertificateRequestStatus.FAILED,
          error: new Error("Failed to execute db ops"),
          failureStage: CaOperationFailureStage.AttachingIssuedCertificate,
          errorMessage: "Failed to attach certificate: Failed to execute db ops"
        });

        expect(mockApprovalLifecycleService.notifyApprovedActionFailed).toHaveBeenCalledWith(
          notifiedRequest,
          "CA 'digicert-ca' (DigiCert CertCentral) issued the certificate, but Infisical couldn't link it to this request. Find it in the certificate inventory before you renew or request it again."
        );
      });
    });

    it("sends no notice for a request nobody approved", async () => {
      const failedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440018",
        projectId: "project-1",
        status: CertificateRequestStatus.FAILED,
        errorMessage: "DigiCert order expired"
      };
      (mockCertificateRequestDAL.findById as any).mockResolvedValue({ ...failedRequest, status: "pending" });
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(failedRequest);

      await service.updateCertificateRequestStatus({
        certificateRequestId: failedRequest.id,
        status: CertificateRequestStatus.FAILED,
        errorMessage: failedRequest.errorMessage
      });

      expect(mockApprovalRequestDAL.findById).not.toHaveBeenCalled();
      expect(mockApprovalLifecycleService.notifyApprovedActionFailed).not.toHaveBeenCalled();
    });
  });

  describe("attachCertificateToRequest", () => {
    it("should attach certificate to request successfully", async () => {
      const mockRequest = {
        id: "550e8400-e29b-41d4-a716-446655440014",
        status: CertificateRequestStatus.PENDING
      };
      const mockCertificate = {
        id: "550e8400-e29b-41d4-a716-446655440015"
      };
      const mockUpdatedRequest = {
        id: "550e8400-e29b-41d4-a716-446655440014",
        status: CertificateRequestStatus.ISSUED,
        certificateId: "550e8400-e29b-41d4-a716-446655440015"
      };

      (mockCertificateRequestDAL.findById as any).mockResolvedValue(mockRequest);
      (mockCertificateDAL.findById as any).mockResolvedValue(mockCertificate);
      (mockCertificateRequestDAL.attachCertificateIfUnlinked as any).mockResolvedValue(mockUpdatedRequest);

      const result = await service.attachCertificateToRequest({
        certificateRequestId: "550e8400-e29b-41d4-a716-446655440014",
        certificateId: "550e8400-e29b-41d4-a716-446655440015"
      });

      expect(mockCertificateRequestDAL.findById).toHaveBeenCalledWith("550e8400-e29b-41d4-a716-446655440014");
      expect(mockCertificateDAL.findById).toHaveBeenCalledWith("550e8400-e29b-41d4-a716-446655440015");
      expect(mockCertificateRequestDAL.attachCertificateIfUnlinked).toHaveBeenCalledWith(
        "550e8400-e29b-41d4-a716-446655440014",
        "550e8400-e29b-41d4-a716-446655440015"
      );
      expect(result).toEqual(mockUpdatedRequest);
    });

    it("should throw NotFoundError when certificate request does not exist", async () => {
      (mockCertificateRequestDAL.findById as any).mockResolvedValue(null);

      await expect(
        service.attachCertificateToRequest({
          certificateRequestId: "550e8400-e29b-41d4-a716-446655440016",
          certificateId: "550e8400-e29b-41d4-a716-446655440017"
        })
      ).rejects.toThrow(NotFoundError);
    });

    it("should throw NotFoundError when certificate does not exist", async () => {
      const mockRequest = {
        id: "550e8400-e29b-41d4-a716-446655440018",
        status: CertificateRequestStatus.PENDING
      };

      (mockCertificateRequestDAL.findById as any).mockResolvedValue(mockRequest);
      (mockCertificateDAL.findById as any).mockResolvedValue(null);

      await expect(
        service.attachCertificateToRequest({
          certificateRequestId: "550e8400-e29b-41d4-a716-446655440018",
          certificateId: "550e8400-e29b-41d4-a716-446655440019"
        })
      ).rejects.toThrow(NotFoundError);
    });

    describe("for an approved renewal an external CA finished", () => {
      const pendingRequest = {
        id: "req-2",
        projectId: "project-1",
        status: CertificateRequestStatus.PENDING,
        profileId: "profile-1",
        applicationId: "app-1",
        commonName: "app.example.com",
        approvalRequestId: "approval-2"
      };
      const approvalRequest = {
        id: "approval-2",
        policyId: "policy-1",
        requesterName: "Dana Approver",
        requesterEmail: "dana@example.com",
        requestData: {
          requestData: {
            certificateRequestId: "req-2",
            renewal: { certificateId: "cert-old", renewalKeySource: "new" }
          }
        }
      };

      beforeEach(() => {
        (mockCertificateRequestDAL.findById as any).mockResolvedValue(pendingRequest);
        (mockCertificateDAL.findById as any).mockResolvedValue({
          id: "cert-new",
          serialNumber: "0a1b",
          renewedFromCertificateId: "cert-old"
        });
        (mockCertificateRequestDAL.attachCertificateIfUnlinked as any).mockResolvedValue({
          ...pendingRequest,
          status: CertificateRequestStatus.ISSUED,
          certificateId: "cert-new"
        });
        mockApprovalRequestDAL.findById.mockResolvedValue(approvalRequest);
        mockApprovalPolicyDAL.findById.mockResolvedValue({ id: "policy-1", name: "prod renewals" });
        mockCertificateProfileDAL.findById.mockResolvedValue({ id: "profile-1", slug: "public-web" });
      });

      it("records the certificate the CA issued, naming the approval request", async () => {
        await service.attachCertificateToRequest({ certificateRequestId: "req-2", certificateId: "cert-new" });

        expect(mockAuditLogService.createAuditLog).toHaveBeenCalledWith({
          projectId: "project-1",
          actor: { type: ActorType.PLATFORM, metadata: {} },
          event: {
            type: EventType.RENEW_CERTIFICATE,
            metadata: expect.objectContaining({
              originalCertificateId: "cert-old",
              newCertificateId: "cert-new",
              serialNumber: "0a1b",
              certificateRequestId: "req-2",
              profileName: "public-web",
              changedAttributes: [],
              status: CertificateRequestStatus.ISSUED,
              approvalRequestId: "approval-2",
              approvalPolicyName: "prod renewals",
              requesterName: "Dana Approver",
              requesterEmail: "dana@example.com"
            })
          }
        });
      });

      it("names the issued certificate when the replica the event reads hasn't caught up", async () => {
        const issued = { id: "cert-new", serialNumber: "0a1b", renewedFromCertificateId: "cert-old" };
        // replicaNode() picks a replica per query, so the existence check can find the row on one replica and the
        // event's read miss it on another.
        (mockCertificateDAL.findById as any)
          .mockImplementation(async (_id: string, tx?: unknown) => (tx === "primary" ? issued : undefined))
          .mockImplementationOnce(async () => issued);

        await service.attachCertificateToRequest({ certificateRequestId: "req-2", certificateId: "cert-new" });

        expect(mockAuditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: expect.objectContaining({
              metadata: expect.objectContaining({ serialNumber: "0a1b", newCertificateId: "cert-new" })
            })
          })
        );
      });

      it("names the certificate the CA renewed when another renewal replaced the requested one meanwhile", async () => {
        (mockCertificateDAL.findById as any).mockResolvedValue({
          id: "cert-new",
          serialNumber: "0a1b",
          renewedFromCertificateId: "cert-mid"
        });

        await service.attachCertificateToRequest({ certificateRequestId: "req-2", certificateId: "cert-new" });

        expect(mockAuditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: expect.objectContaining({
              metadata: expect.objectContaining({ originalCertificateId: "cert-mid" })
            })
          })
        );
      });

      it("keeps the event when looking up a label fails", async () => {
        mockCertificateProfileDAL.findById.mockRejectedValue(new Error("connection reset"));

        await service.attachCertificateToRequest({ certificateRequestId: "req-2", certificateId: "cert-new" });

        expect(mockAuditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: expect.objectContaining({
              metadata: expect.objectContaining({ newCertificateId: "cert-new", profileName: "" })
            })
          })
        );
      });

      it("records nothing again when a retry attaches the same certificate", async () => {
        (mockCertificateRequestDAL.attachCertificateIfUnlinked as any).mockResolvedValue(null);
        (mockCertificateRequestDAL.findById as any).mockResolvedValue({
          ...pendingRequest,
          status: CertificateRequestStatus.ISSUED,
          certificateId: "cert-new"
        });

        const attached = await service.attachCertificateToRequest({
          certificateRequestId: "req-2",
          certificateId: "cert-new"
        });

        expect(attached).toEqual(expect.objectContaining({ certificateId: "cert-new" }));
        expect(mockAuditLogService.createAuditLog).not.toHaveBeenCalled();
      });

      it("keeps an issued request on its certificate when a concurrent run attaches another", async () => {
        (mockCertificateRequestDAL.attachCertificateIfUnlinked as any).mockResolvedValue(null);
        (mockCertificateRequestDAL.findById as any).mockResolvedValue({
          ...pendingRequest,
          status: CertificateRequestStatus.ISSUED,
          certificateId: "cert-new"
        });

        const attached = await service.attachCertificateToRequest({
          certificateRequestId: "req-2",
          certificateId: "cert-other"
        });

        expect(attached).toBeNull();
        expect(mockCertificateRequestDAL.attachCertificate).not.toHaveBeenCalled();
        expect(mockAuditLogService.createAuditLog).not.toHaveBeenCalled();
      });

      it("records nothing for an approved issuance", async () => {
        mockApprovalRequestDAL.findById.mockResolvedValue({
          ...approvalRequest,
          requestData: { requestData: { certificateRequestId: "req-2" } }
        });

        await service.attachCertificateToRequest({ certificateRequestId: "req-2", certificateId: "cert-new" });

        expect(mockAuditLogService.createAuditLog).not.toHaveBeenCalled();
      });
    });
  });

  describe("cancelCertificateRequest", () => {
    const requestId = "550e8400-e29b-41d4-a716-446655440100";
    const projectId = "550e8400-e29b-41d4-a716-446655440003";
    const applicationId = "550e8400-e29b-41d4-a716-446655440200";

    const cancelInput = {
      actor: ACTOR,
      certificateRequestId: requestId
    };

    const projectPermissionWithEdit = {
      permission: createMongoAbility<ProjectPermissionSet>([
        {
          action: ProjectPermissionCertificateActions.Edit,
          subject: ProjectPermissionSub.Certificates
        }
      ])
    };

    const projectPermissionWithoutEdit = {
      permission: createMongoAbility<ProjectPermissionSet>([
        {
          action: ProjectPermissionCertificateActions.Read,
          subject: ProjectPermissionSub.Certificates
        }
      ])
    };

    it("cancels a PENDING request and emits cancelled:true with snapshot", async () => {
      const pendingRow = {
        id: requestId,
        status: CertificateRequestStatus.PENDING,
        projectId,
        applicationId: null,
        altNames: null,
        commonName: "test.example.com",
        pendingMessage: "Performing DNS-01 challenge"
      };
      const updatedRow = {
        ...pendingRow,
        status: CertificateRequestStatus.FAILED,
        pendingMessage: null,
        errorMessage: "Cancelled by user"
      };

      (mockCertificateRequestDAL.findById as any).mockResolvedValue(pendingRow);
      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(
        asPermission(projectPermissionWithEdit)
      );
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(updatedRow);
      (mockUserDAL.findById as any).mockResolvedValue({
        firstName: "Carlos",
        lastName: "M",
        email: "carlos@infisical.com"
      });

      const result = await service.cancelCertificateRequest(cancelInput);

      expect(mockCertificateRequestDAL.transitionFromPending).toHaveBeenCalledWith(
        requestId,
        CertificateRequestStatus.FAILED,
        "Cancelled by user Carlos M"
      );
      expect(mockQueueService.cancelActiveJob).toHaveBeenCalledWith(
        expect.anything(),
        `certificate-issuance-${requestId}`,
        "Cancelled by user Carlos M"
      );
      expect(mockQueueService.stopJobById).toHaveBeenCalledWith(expect.anything(), `certificate-issuance-${requestId}`);
      expect(result).toEqual({
        certificateRequest: updatedRow,
        projectId,
        cancelled: true,
        previousStatus: CertificateRequestStatus.PENDING,
        previousPendingMessage: "Performing DNS-01 challenge",
        applicationId: null,
        applicationName: null
      });
    });

    describe("a request waiting on CA validation", () => {
      const caId = "550e8400-e29b-41d4-a716-446655440300";
      const metadata = JSON.stringify({ digicert: { orderId: 7001, previousCertificateId: 50001 } });
      const validationRow = {
        id: requestId,
        status: CertificateRequestStatus.PENDING_VALIDATION,
        projectId,
        applicationId: null,
        altNames: null,
        commonName: "test.example.com",
        pendingMessage: "Awaiting CA validation",
        caId,
        metadata
      };

      const cancelValidationRow = async (externalCaType: CaType) => {
        (mockCertificateRequestDAL.findById as any).mockResolvedValue(validationRow);
        (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(
          asPermission(projectPermissionWithEdit)
        );
        (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue({
          ...validationRow,
          status: CertificateRequestStatus.FAILED
        });
        (mockUserDAL.findById as any).mockResolvedValue({ username: "john.smith" });
        (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
          id: caId,
          externalCa: { type: externalCaType }
        });

        return service.cancelCertificateRequest(cancelInput);
      };

      it("hands the request to DigiCert so a pending reissue is cancelled there", async () => {
        await cancelValidationRow(CaType.DIGICERT);

        expect(mockDigicertFns.cancelPendingRequest).toHaveBeenCalledWith({ caId, metadata });
      });

      it("leaves other CAs alone", async () => {
        await cancelValidationRow(CaType.ACME);

        expect(mockDigicertFns.cancelPendingRequest).not.toHaveBeenCalled();
        expect(mockZerosslFns.cancelPendingRequest).not.toHaveBeenCalled();
      });

      it("keeps the request open when DigiCert does not cancel the reissue", async () => {
        mockDigicertFns.cancelPendingRequest.mockRejectedValueOnce(
          new Error("DigiCert didn't cancel the reissue on order 7001, so the request is still open.")
        );

        await expect(cancelValidationRow(CaType.DIGICERT)).rejects.toThrow("so the request is still open");
        expect(mockCertificateRequestDAL.transitionFromPending).not.toHaveBeenCalled();
      });

      it("hands the request to ZeroSSL so a pending order is cancelled there", async () => {
        await cancelValidationRow(CaType.ZEROSSL);

        expect(mockZerosslFns.cancelPendingRequest).toHaveBeenCalledWith({ caId, metadata });
        expect(mockDigicertFns.cancelPendingRequest).not.toHaveBeenCalled();
      });

      it("keeps the request open when ZeroSSL rejects cancellation", async () => {
        mockZerosslFns.cancelPendingRequest.mockRejectedValueOnce(
          new Error("ZeroSSL is currently issuing certificate z-1, so it cannot be cancelled right now.")
        );

        await expect(cancelValidationRow(CaType.ZEROSSL)).rejects.toThrow("cannot be cancelled right now");
        expect(mockCertificateRequestDAL.transitionFromPending).not.toHaveBeenCalled();
      });

      it.each([
        [CaType.ZEROSSL, mockZerosslFns],
        [CaType.DIGICERT, mockDigicertFns]
      ])(
        "cancels upstream %s order if worker transitions PENDING to PENDING_VALIDATION during cancel",
        async (externalCaType, upstreamFns) => {
          const pendingRow = {
            ...validationRow,
            status: CertificateRequestStatus.PENDING,
            metadata: null
          };
          const failedRow = {
            ...validationRow,
            status: CertificateRequestStatus.FAILED
          };
          (mockCertificateRequestDAL.findById as any)
            .mockResolvedValueOnce(pendingRow)
            .mockResolvedValueOnce(validationRow);
          (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(
            asPermission(projectPermissionWithEdit)
          );
          (mockCertificateAuthorityDAL.findByIdWithAssociatedCa as any).mockResolvedValue({
            id: caId,
            externalCa: { type: externalCaType }
          });
          (mockCertificateRequestDAL.transitionFromPending as any)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(failedRow);
          (mockUserDAL.findById as any).mockResolvedValue({ username: "john.smith" });

          const result = await service.cancelCertificateRequest(cancelInput);

          expect(upstreamFns.cancelPendingRequest).toHaveBeenCalledWith({ caId, metadata });
          expect(mockCertificateRequestDAL.transitionFromPending).toHaveBeenCalledWith(
            requestId,
            CertificateRequestStatus.FAILED,
            "Cancelled by user john.smith",
            undefined,
            { fromStatuses: [CertificateRequestStatus.PENDING] }
          );
          expect(mockCertificateRequestDAL.transitionFromPending).toHaveBeenCalledWith(
            requestId,
            CertificateRequestStatus.FAILED,
            "Cancelled by user john.smith",
            undefined,
            { fromStatuses: [CertificateRequestStatus.PENDING_VALIDATION] }
          );
          expect(result.cancelled).toBe(true);
        }
      );
    });

    it("returns cancelled:false when the worker races to a terminal status", async () => {
      const pendingRow = {
        id: requestId,
        status: CertificateRequestStatus.PENDING_VALIDATION,
        projectId,
        applicationId: null,
        altNames: null,
        commonName: "test.example.com",
        pendingMessage: "Awaiting CA validation"
      };
      const refreshedRow = {
        ...pendingRow,
        status: CertificateRequestStatus.ISSUED,
        pendingMessage: null
      };

      (mockCertificateRequestDAL.findById as any).mockResolvedValueOnce(pendingRow).mockResolvedValueOnce(refreshedRow);
      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(
        asPermission(projectPermissionWithEdit)
      );
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(null);
      (mockUserDAL.findById as any).mockResolvedValue({ username: "carlos" });

      const result = await service.cancelCertificateRequest(cancelInput);

      expect(mockCertificateRequestDAL.transitionFromPending).toHaveBeenCalledTimes(1);
      expect(mockQueueService.cancelActiveJob).not.toHaveBeenCalled();
      expect(mockQueueService.stopJobById).not.toHaveBeenCalled();
      expect(result).toEqual({
        certificateRequest: refreshedRow,
        projectId,
        cancelled: false,
        previousStatus: CertificateRequestStatus.PENDING_VALIDATION,
        previousPendingMessage: "Awaiting CA validation",
        applicationId: null,
        applicationName: null
      });
    });

    it("returns cancelled:false when the request is already in a terminal status", async () => {
      const terminalRow = {
        id: requestId,
        status: CertificateRequestStatus.ISSUED,
        projectId,
        applicationId: null,
        altNames: null,
        commonName: "test.example.com",
        pendingMessage: null
      };

      (mockCertificateRequestDAL.findById as any).mockResolvedValue(terminalRow);
      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(
        asPermission(projectPermissionWithEdit)
      );

      const result = await service.cancelCertificateRequest(cancelInput);

      expect(mockCertificateRequestDAL.transitionFromPending).not.toHaveBeenCalled();
      expect(mockQueueService.cancelActiveJob).not.toHaveBeenCalled();
      expect(mockQueueService.stopJobById).not.toHaveBeenCalled();
      expect(result).toEqual({
        certificateRequest: terminalRow,
        projectId,
        cancelled: false,
        previousStatus: CertificateRequestStatus.ISSUED,
        previousPendingMessage: null,
        applicationId: null,
        applicationName: null
      });
    });

    it("throws NotFoundError when the request does not exist", async () => {
      (mockCertificateRequestDAL.findById as any).mockResolvedValue(null);

      await expect(service.cancelCertificateRequest(cancelInput)).rejects.toThrow(NotFoundError);
      expect(mockProjectPermissionService.getProjectPermission).not.toHaveBeenCalled();
    });

    it("falls back to App-scoped Edit when the project role lacks cert Edit", async () => {
      const pendingRow = {
        id: requestId,
        status: CertificateRequestStatus.PENDING,
        projectId,
        applicationId,
        altNames: null,
        commonName: "test.example.com",
        pendingMessage: null
      };
      const updatedRow = { ...pendingRow, status: CertificateRequestStatus.FAILED, pendingMessage: null };

      (mockCertificateRequestDAL.findById as any).mockResolvedValue(pendingRow);
      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(
        asPermission(projectPermissionWithoutEdit)
      );
      (mockCertManagerDomain.getApplicationPermission as any).mockResolvedValue(
        Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] })
      );
      (mockCertificateRequestDAL.transitionFromPending as any).mockResolvedValue(updatedRow);
      (mockUserDAL.findById as any).mockResolvedValue({ username: "carlos" });

      const result = await service.cancelCertificateRequest(cancelInput);

      expect(mockCertManagerDomain.getApplicationPermission).toHaveBeenCalledWith(
        expect.objectContaining({ applicationId })
      );
      expect(result.cancelled).toBe(true);
    });

    it("throws PermissionDeniedError when neither project nor App permission allow Edit", async () => {
      const pendingRow = {
        id: requestId,
        status: CertificateRequestStatus.PENDING,
        projectId,
        applicationId,
        altNames: null,
        commonName: "test.example.com",
        pendingMessage: null
      };

      (mockCertificateRequestDAL.findById as any).mockResolvedValue(pendingRow);
      (mockProjectPermissionService.getProjectPermission as any).mockResolvedValue(
        asPermission(projectPermissionWithoutEdit)
      );
      (mockCertManagerDomain.getApplicationPermission as any).mockResolvedValue(Permission.fromRules({ rules: [] }));

      await expect(service.cancelCertificateRequest(cancelInput)).rejects.toThrow(PermissionDeniedError);
      expect(mockCertificateRequestDAL.transitionFromPending).not.toHaveBeenCalled();
    });
  });
});
