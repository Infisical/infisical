import { TCertificateRequests } from "@app/db/schemas";

import { CertificateRequestStatus } from "../../certificate-common/certificate-constants";
import { TDigiCertApiClient } from "./digicert-api-client";
import { DigiCertProcessorOutcome } from "./digicert-certificate-authority-enums";
import {
  processDigiCertPendingValidationRequest,
  TProcessDigiCertRequestDeps
} from "./digicert-certificate-authority-processor";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const CA_ID = "ca-1";
const ORDER_ID = 7001;
const PREVIOUS_CERTIFICATE_ID = 50001;
const REISSUED_CERTIFICATE_ID = 50002;
const ORIGINAL_CERTIFICATE_ID = "00000000-0000-4000-8000-000000000001";
const PRIMARY_NODE = { primary: true };
const TX_SENTINEL = { tx: true };

const buildRequest = (
  orderPlacedAt = new Date().toISOString(),
  overrides?: {
    applicationId?: string | null;
    digicertMetadata?: Record<string, unknown>;
  }
) =>
  ({
    id: "request-1",
    caId: CA_ID,
    projectId: "project-1",
    profileId: "profile-1",
    applicationId: overrides?.applicationId ?? null,
    commonName: "example.com",
    altNames: "example.com,www.example.com",
    keyUsages: [],
    extendedKeyUsages: [],
    keyAlgorithm: "RSA_2048",
    signatureAlgorithm: "RSA-SHA256",
    encryptedPrivateKey: null,
    metadata: JSON.stringify({
      digicert: {
        orderId: ORDER_ID,
        productNameId: "ssl_basic",
        organizationId: 777,
        orderPlacedAt,
        previousCertificateId: PREVIOUS_CERTIFICATE_ID,
        isRenewal: true,
        originalCertificateId: ORIGINAL_CERTIFICATE_ID,
        ...overrides?.digicertMetadata
      }
    })
  }) as unknown as TCertificateRequests;

const buildDeps = () => {
  const attachCertificateIfUnlinked = vi.fn().mockResolvedValue({ id: "request-1" });
  const fetchAndAttachIssuedCertificate = vi.fn(
    async ({
      applicationId,
      onAttachCertificate
    }: {
      applicationId?: string | null;
      onAttachCertificate?: (certificateId: string, tx: unknown) => Promise<boolean>;
    }): Promise<{
      certificateId: string | null;
      certificatePem: string;
      replacedCertificateId: string | null;
      applicationId: string | null;
    }> => {
      if (onAttachCertificate && !(await onAttachCertificate("new-cert", TX_SENTINEL))) {
        return { certificateId: null, certificatePem: "", replacedCertificateId: null, applicationId: null };
      }
      return {
        certificateId: "new-cert",
        certificatePem: "",
        replacedCertificateId: ORIGINAL_CERTIFICATE_ID,
        applicationId: applicationId ?? null
      };
    }
  );
  const cancelReissue = vi.fn().mockResolvedValue(true);
  const certificateSyncDAL = {
    findPkiSyncIdsByCertificateId: vi.fn().mockResolvedValue([]),
    primaryNode: vi.fn().mockReturnValue(PRIMARY_NODE)
  };
  const pkiSyncDAL = {
    find: vi.fn().mockResolvedValue([])
  };
  const pkiSyncQueue = {
    queuePkiSyncSyncCertificatesById: vi.fn().mockResolvedValue(undefined),
    queuePkiSyncLinkMatchingCertificates: vi.fn().mockResolvedValue(undefined)
  };
  const deps = {
    certificateAuthorityDAL: { findByIdWithAssociatedCa: vi.fn() },
    appConnectionDAL: { findById: vi.fn() },
    kmsDataKeyService: { createCipherPairWithDataKey: vi.fn() },
    certificateRequestDAL: {
      updateById: vi.fn(),
      setPendingMessage: vi.fn(),
      attachCertificateIfUnlinked
    },
    certificateRequestService: {
      updateCertificateRequestStatus: vi.fn(),
      recordApprovedRenewalIssued: vi.fn()
    },
    digicertFns: { fetchAndAttachIssuedCertificate, cancelReissue },
    projectDAL: { findById: vi.fn().mockResolvedValue({ orgId: "org-1" }) },
    telemetryService: { sendPostHogEvents: vi.fn() },
    certificateAlertEventEmitter: { notify: vi.fn() },
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue
  } as unknown as TProcessDigiCertRequestDeps;
  return {
    deps,
    fetchAndAttachIssuedCertificate,
    cancelReissue,
    attachCertificateIfUnlinked,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue
  };
};

const buildClientCache = (client: Partial<TDigiCertApiClient>) => new Map([[CA_ID, client as TDigiCertApiClient]]);

describe("processDigiCertPendingValidationRequest reissue", () => {
  test("keeps waiting while the order still reports the certificate being replaced", async () => {
    const { deps, fetchAndAttachIssuedCertificate } = buildDeps();
    const checkValidation = vi.fn().mockResolvedValue({
      order_status: "issued",
      certificate_id: PREVIOUS_CERTIFICATE_ID
    });
    const client = {
      getOrder: vi.fn().mockResolvedValue({
        id: ORDER_ID,
        status: "reissue_pending",
        certificate: { id: PREVIOUS_CERTIFICATE_ID }
      }),
      checkValidation
    };

    const result = await processDigiCertPendingValidationRequest(deps, buildRequest(), buildClientCache(client));

    expect(checkValidation).toHaveBeenCalledWith(ORDER_ID);
    expect(fetchAndAttachIssuedCertificate).not.toHaveBeenCalled();
    expect(result.status).toBe(CertificateRequestStatus.PENDING_VALIDATION);
  });

  test("attaches the reissued certificate once DigiCert issues it", async () => {
    const { deps, fetchAndAttachIssuedCertificate } = buildDeps();
    const client = {
      getOrder: vi.fn().mockResolvedValue({
        id: ORDER_ID,
        status: "issued",
        certificate: { id: REISSUED_CERTIFICATE_ID }
      }),
      checkValidation: vi.fn()
    };

    const result = await processDigiCertPendingValidationRequest(deps, buildRequest(), buildClientCache(client));

    expect(fetchAndAttachIssuedCertificate).toHaveBeenCalledWith(
      expect.objectContaining({ digicertCertificateId: REISSUED_CERTIFICATE_ID, digicertOrderId: ORDER_ID })
    );
    expect(result.status).toBe(CertificateRequestStatus.ISSUED);
  });

  test("cancels a reissue that DigiCert hasn't finished within 24 hours", async () => {
    const { deps, cancelReissue } = buildDeps();
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

    const client = {
      getOrder: vi.fn().mockResolvedValue({
        id: ORDER_ID,
        status: "reissue_pending",
        certificate: { id: PREVIOUS_CERTIFICATE_ID }
      }),
      checkValidation: vi.fn().mockResolvedValue({ order_status: "reissue_pending", dcv_status: "pending" })
    };

    const result = await processDigiCertPendingValidationRequest(deps, buildRequest(dayAgo), buildClientCache(client));

    expect(cancelReissue).toHaveBeenCalledWith({ caId: CA_ID, orderId: ORDER_ID });
    expect(result.status).toBe(CertificateRequestStatus.FAILED);
    expect(deps.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: expect.stringContaining(`within 24 hours, so it was canceled`) as string
      })
    );
  });

  test("attaches a reissue DigiCert finished after 24 hours instead of timing it out", async () => {
    const { deps, fetchAndAttachIssuedCertificate, cancelReissue } = buildDeps();
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const client = {
      getOrder: vi.fn().mockResolvedValue({
        id: ORDER_ID,
        status: "issued",
        certificate: { id: REISSUED_CERTIFICATE_ID }
      }),
      checkValidation: vi.fn()
    };

    const result = await processDigiCertPendingValidationRequest(deps, buildRequest(dayAgo), buildClientCache(client));

    expect(fetchAndAttachIssuedCertificate).toHaveBeenCalledWith(
      expect.objectContaining({ digicertCertificateId: REISSUED_CERTIFICATE_ID })
    );
    expect(cancelReissue).not.toHaveBeenCalled();
    expect(result.status).toBe(CertificateRequestStatus.ISSUED);
  });
});

describe("processDigiCertPendingValidationRequest pending message", () => {
  test("keeps the automatic domain validation failures in the message after each check", async () => {
    const { deps } = buildDeps();
    const request = buildRequest();
    const metadata = JSON.parse(request.metadata as string) as { digicert: Record<string, unknown> };
    metadata.digicert.domainValidationFailures = ["Couldn't validate example.com automatically: Authentication error"];
    const client = {
      getOrder: vi.fn().mockResolvedValue({ id: ORDER_ID, status: "pending", certificate: { id: 1 } }),
      checkValidation: vi.fn().mockResolvedValue({ order_status: "pending" })
    };

    await processDigiCertPendingValidationRequest(
      deps,
      { ...request, metadata: JSON.stringify(metadata) },
      buildClientCache(client)
    );

    expect(deps.certificateRequestDAL.setPendingMessage).toHaveBeenCalledWith(
      request.id,
      expect.stringContaining(
        "When the order was placed: Couldn't validate example.com automatically: Authentication error"
      )
    );
  });

  test("keeps the automatic domain validation failures when the order times out", async () => {
    const { deps } = buildDeps();
    const request = buildRequest(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString());
    const metadata = JSON.parse(request.metadata as string) as { digicert: Record<string, unknown> };
    metadata.digicert.domainValidationFailures = ["Couldn't validate example.com automatically: Authentication error"];
    const client = {
      getOrder: vi.fn().mockResolvedValue({
        id: ORDER_ID,
        status: "reissue_pending",
        certificate: { id: PREVIOUS_CERTIFICATE_ID }
      }),
      checkValidation: vi.fn().mockResolvedValue({ order_status: "reissue_pending" })
    };

    await processDigiCertPendingValidationRequest(
      deps,
      { ...request, metadata: JSON.stringify(metadata) },
      buildClientCache(client)
    );

    expect(deps.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage: expect.stringContaining(
          "Submit a new request to reissue again. When the order was placed: Couldn't validate example.com automatically: Authentication error"
        ) as string
      })
    );
  });
});

describe("processDigiCertPendingValidationRequest PKI sync carryover", () => {
  const issuedClient = (certificateId = REISSUED_CERTIFICATE_ID) => ({
    getOrder: vi.fn().mockResolvedValue({
      id: ORDER_ID,
      status: "issued",
      certificate: { id: certificateId }
    }),
    checkValidation: vi.fn()
  });

  test("triggers auto-sync on the primary for a renewed certificate without application reconciliation when unscoped", async () => {
    const { deps, certificateSyncDAL, pkiSyncDAL, pkiSyncQueue } = buildDeps();
    certificateSyncDAL.findPkiSyncIdsByCertificateId.mockResolvedValue(["sync-1", "sync-2"]);
    pkiSyncDAL.find.mockResolvedValue([{ id: "sync-1" }]);

    const request = buildRequest(undefined, {
      digicertMetadata: { previousCertificateId: undefined }
    });
    const result = await processDigiCertPendingValidationRequest(deps, request, buildClientCache(issuedClient()));

    expect(result.status).toBe(CertificateRequestStatus.ISSUED);
    expect(certificateSyncDAL.findPkiSyncIdsByCertificateId).toHaveBeenCalledWith("new-cert", PRIMARY_NODE);
    expect(pkiSyncDAL.find).toHaveBeenCalledWith(
      { isAutoSyncEnabled: true, $in: { id: ["sync-1", "sync-2"] } },
      PRIMARY_NODE
    );
    expect(pkiSyncQueue.queuePkiSyncSyncCertificatesById).toHaveBeenCalledWith({ syncId: "sync-1" });
    expect(pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).not.toHaveBeenCalled();
  });

  test("triggers auto-sync and queues application filter reconciliation for both the reissued and replaced certificates", async () => {
    const { deps, fetchAndAttachIssuedCertificate, certificateSyncDAL, pkiSyncDAL, pkiSyncQueue } = buildDeps();
    fetchAndAttachIssuedCertificate.mockResolvedValue({
      certificateId: "new-cert",
      certificatePem: "",
      replacedCertificateId: "chained-cert",
      applicationId: "app-1"
    });
    certificateSyncDAL.findPkiSyncIdsByCertificateId.mockResolvedValue(["sync-1"]);
    pkiSyncDAL.find.mockResolvedValue([{ id: "sync-1" }]);

    const request = buildRequest(undefined, { applicationId: "app-1" });
    const result = await processDigiCertPendingValidationRequest(deps, request, buildClientCache(issuedClient()));

    expect(result.status).toBe(CertificateRequestStatus.ISSUED);
    expect(pkiSyncQueue.queuePkiSyncSyncCertificatesById).toHaveBeenCalledWith({ syncId: "sync-1" });
    expect(pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).toHaveBeenCalledWith({
      certificateId: "new-cert",
      applicationId: "app-1"
    });
    expect(pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).toHaveBeenCalledWith({
      certificateId: "chained-cert",
      applicationId: "app-1"
    });
    expect(pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).not.toHaveBeenCalledWith({
      certificateId: ORIGINAL_CERTIFICATE_ID,
      applicationId: "app-1"
    });
  });

  test.each([
    ["unlinked renewal", { isRenewal: true, originalCertificateId: ORIGINAL_CERTIFICATE_ID }],
    ["first issuance", { isRenewal: undefined, originalCertificateId: undefined, previousCertificateId: undefined }]
  ])(
    "skips renewal auto-sync for %s while reconciling an application-scoped certificate",
    async (_label, digicertMetadata) => {
      const { deps, fetchAndAttachIssuedCertificate, certificateSyncDAL, pkiSyncQueue } = buildDeps();
      fetchAndAttachIssuedCertificate.mockResolvedValue({
        certificateId: "new-cert",
        certificatePem: "",
        replacedCertificateId: null,
        applicationId: "app-1"
      });

      const request = buildRequest(undefined, { applicationId: "app-1", digicertMetadata });
      await processDigiCertPendingValidationRequest(deps, request, buildClientCache(issuedClient()));

      expect(certificateSyncDAL.findPkiSyncIdsByCertificateId).not.toHaveBeenCalled();
      expect(pkiSyncQueue.queuePkiSyncSyncCertificatesById).not.toHaveBeenCalled();
      expect(pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).toHaveBeenCalledTimes(1);
      expect(pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).toHaveBeenCalledWith({
        certificateId: "new-cert",
        applicationId: "app-1"
      });
    }
  );

  test("skips syncs and alerts when the request was cancelled or already finalized before attachment", async () => {
    const { deps, attachCertificateIfUnlinked, certificateSyncDAL, pkiSyncQueue } = buildDeps();
    attachCertificateIfUnlinked.mockResolvedValue(null);

    const request = buildRequest(undefined, { applicationId: "app-1" });
    const result = await processDigiCertPendingValidationRequest(deps, request, buildClientCache(issuedClient()));

    expect(attachCertificateIfUnlinked).toHaveBeenCalledWith(request.id, "new-cert", TX_SENTINEL);
    expect(result.status).toBe(DigiCertProcessorOutcome.Skipped);
    expect(certificateSyncDAL.findPkiSyncIdsByCertificateId).not.toHaveBeenCalled();
    expect(pkiSyncQueue.queuePkiSyncSyncCertificatesById).not.toHaveBeenCalled();
    expect(pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).not.toHaveBeenCalled();
    expect(deps.certificateRequestService.recordApprovedRenewalIssued).not.toHaveBeenCalled();
    expect(deps.telemetryService.sendPostHogEvents).not.toHaveBeenCalled();
    expect(deps.certificateAlertEventEmitter.notify).not.toHaveBeenCalled();
  });
});
