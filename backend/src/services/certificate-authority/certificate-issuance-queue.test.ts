import { BadRequestError, DatabaseError, InternalServerError } from "@app/lib/errors";

import { CaOperationFailureStage } from "../certificate-common/certificate-constants";
import { CertificateRequestStatus } from "../certificate-request/certificate-request-types";
import { CaStatus, CaType } from "./certificate-authority-enums";
import { certificateIssuanceQueueFactory, TIssueCertificateFromProfileJobData } from "./certificate-issuance-queue";

const digicertFns = {
  orderCertificate: vi.fn(),
  reissueCertificate: vi.fn(),
  cancelReissue: vi.fn(),
  fetchAndAttachIssuedCertificate: vi.fn()
};

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("./digicert/digicert-certificate-authority-fns", () => ({
  DigiCertCertificateAuthorityFns: () => digicertFns
}));

const orderFns = {
  [CaType.AZURE_AD_CS]: { orderCertificate: vi.fn() },
  [CaType.ADCS]: { orderCertificate: vi.fn() },
  [CaType.AWS_ACM_PUBLIC_CA]: { orderCertificate: vi.fn() },
  [CaType.AWS_PCA]: { orderCertificate: vi.fn() },
  [CaType.VENAFI_TPP]: { orderCertificate: vi.fn() }
};
vi.mock("./azure-ad-cs/azure-ad-cs-certificate-authority-fns", () => ({
  AzureAdCsCertificateAuthorityFns: () => orderFns[CaType.AZURE_AD_CS]
}));
vi.mock("./adcs/adcs-certificate-authority-fns", () => ({ ADCSCertificateAuthorityFns: () => orderFns[CaType.ADCS] }));
vi.mock("./aws-acm-public-ca/aws-acm-public-ca-certificate-authority-fns", () => ({
  AwsAcmPublicCaCertificateAuthorityFns: () => orderFns[CaType.AWS_ACM_PUBLIC_CA]
}));
vi.mock("./aws-pca/aws-pca-certificate-authority-fns", () => ({
  AwsPcaCertificateAuthorityFns: () => orderFns[CaType.AWS_PCA]
}));
vi.mock("./venafi-tpp/venafi-tpp-certificate-authority-fns", () => ({
  VenafiTppCertificateAuthorityFns: () => orderFns[CaType.VENAFI_TPP]
}));

const CA_ID = "ca-1";
const ORDER_ID = 7001;
const ORIGINAL_CERTIFICATE_ID = "00000000-0000-4000-8000-000000000001";
const CERTIFICATE_REQUEST_ID = "00000000-0000-4000-8000-000000000002";

const stubDeps = () => {
  const stubs = new Map<string, unknown>();
  return new Proxy({} as Record<string, unknown>, {
    get: (_target, property: string) => {
      if (!stubs.has(property)) stubs.set(property, vi.fn());
      return stubs.get(property);
    }
  });
};

const buildQueue = (extraDeps: Record<string, unknown> = {}) => {
  let runJob: ((job: { data: TIssueCertificateFromProfileJobData }) => Promise<void>) | undefined;
  const queueService = {
    start: vi.fn((_queue: string, handler: typeof runJob) => {
      runJob = handler;
    }),
    queue: vi.fn()
  };
  const certificateAuthorityDAL = {
    findByIdWithAssociatedCa: vi.fn().mockResolvedValue({
      id: CA_ID,
      name: "digicert-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: CaType.DIGICERT }
    })
  };
  const certificateDAL = {
    primaryNode: vi.fn(),
    updateById: vi.fn(),
    findById: vi.fn().mockResolvedValue({
      id: ORIGINAL_CERTIFICATE_ID,
      externalMetadata: { type: CaType.DIGICERT, orderId: ORDER_ID, certificateId: 50001 }
    })
  };
  const certificateRequestDAL = {
    findById: vi.fn().mockResolvedValue({ id: CERTIFICATE_REQUEST_ID, status: CertificateRequestStatus.PENDING }),
    setPendingMessage: vi.fn(),
    transitionToPendingValidation: vi.fn().mockResolvedValue(true),
    attachCertificateIfUnlinked: vi.fn().mockResolvedValue({ id: CERTIFICATE_REQUEST_ID })
  };
  const certificateRequestService = {
    updateCertificateRequestStatus: vi.fn().mockResolvedValue(undefined),
    attachCertificateToRequest: vi.fn().mockResolvedValue(undefined),
    recordApprovedRenewalIssued: vi.fn().mockResolvedValue(undefined)
  };
  const certificateSyncDAL = {
    findPkiSyncIdsByCertificateId: vi.fn().mockResolvedValue([]),
    addCertificates: vi.fn().mockResolvedValue([]),
    findByPkiSyncAndCertificate: vi.fn().mockResolvedValue(undefined),
    updateSyncMetadata: vi.fn().mockResolvedValue(undefined),
    primaryNode: vi.fn().mockReturnValue({ primary: true })
  };
  const pkiSyncDAL = {
    find: vi.fn().mockResolvedValue([])
  };
  const pkiSyncQueue = {
    queuePkiSyncSyncCertificatesById: vi.fn().mockResolvedValue(undefined),
    queuePkiSyncLinkMatchingCertificates: vi.fn().mockResolvedValue(undefined)
  };

  certificateIssuanceQueueFactory({
    ...stubDeps(),
    queueService,
    certificateAuthorityDAL,
    certificateDAL,
    certificateRequestDAL,
    certificateRequestService,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateAlertEventEmitter: { notify: vi.fn() },
    projectDAL: { findById: vi.fn().mockResolvedValue({ orgId: "org-1" }) },
    telemetryService: { sendPostHogEvents: vi.fn() },
    ...extraDeps
  } as unknown as Parameters<typeof certificateIssuanceQueueFactory>[0]);

  const run = (data: Partial<TIssueCertificateFromProfileJobData>) =>
    runJob!({
      data: {
        certificateId: "renewal-1",
        caId: CA_ID,
        caType: CaType.DIGICERT,
        commonName: "example.com",
        altNames: [{ type: "dns_name", value: "example.com" }],
        ttl: "90d",
        signatureAlgorithm: "RSA-SHA256",
        keyAlgorithm: "RSA_2048",
        isRenewal: true,
        originalCertificateId: ORIGINAL_CERTIFICATE_ID,
        certificateRequestId: CERTIFICATE_REQUEST_ID,
        ...data
      }
    });
  return Object.assign(run, {
    certificateAuthorityDAL,
    certificateDAL,
    certificateRequestDAL,
    certificateRequestService,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue
  });
};

const digicertResult = {
  metadata: {
    digicert: {
      orderId: ORDER_ID,
      productNameId: "ssl_basic",
      organizationId: 777,
      orderPlacedAt: new Date().toISOString()
    }
  },
  privateKey: "",
  orderId: ORDER_ID
};

describe("certificate issuance queue, DigiCert renewals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    digicertFns.orderCertificate.mockResolvedValue(digicertResult);
    digicertFns.reissueCertificate.mockResolvedValue(digicertResult);
  });

  test("reissues on the original certificate's DigiCert order when reissue is requested", async () => {
    const runJob = buildQueue();

    await runJob({ externalConfiguration: { reissue: true } });

    expect(digicertFns.reissueCertificate).toHaveBeenCalledWith(
      expect.objectContaining({
        caId: CA_ID,
        orderId: ORDER_ID,
        originalCertificateId: ORIGINAL_CERTIFICATE_ID,
        onBeforeOrder: expect.any(Function) as unknown
      })
    );
    expect(digicertFns.orderCertificate).not.toHaveBeenCalled();
  });

  test("places a new order linked to the original order for a plain renewal", async () => {
    const runJob = buildQueue();

    await runJob({});

    expect(digicertFns.orderCertificate).toHaveBeenCalledWith(
      expect.objectContaining({
        caId: CA_ID,
        renewalOfOrderId: ORDER_ID,
        onBeforeOrder: expect.any(Function) as unknown
      })
    );
    expect(digicertFns.reissueCertificate).not.toHaveBeenCalled();
  });

  test("hands a reissue to the poller before DigiCert is called", async () => {
    const runJob = buildQueue();
    const reissueMetadata = { ...digicertResult.metadata.digicert, previousCertificateId: 50001 };
    digicertFns.reissueCertificate.mockImplementation(
      async ({ onBeforeSubmit }: { onBeforeSubmit: (prepared: object) => Promise<void> }) => {
        await onBeforeSubmit({ metadata: { digicert: reissueMetadata }, privateKey: "" });
        expect(runJob.certificateRequestDAL.transitionToPendingValidation).toHaveBeenCalledWith(
          CERTIFICATE_REQUEST_ID,
          expect.objectContaining({ metadata: expect.stringContaining('"previousCertificateId":50001') as string })
        );
        return digicertResult;
      }
    );

    await runJob({ externalConfiguration: { reissue: true }, csr: "csr" });

    expect(runJob.certificateRequestDAL.transitionToPendingValidation).toHaveBeenCalledTimes(1);
  });

  test("leaves a handed-off reissue pending when DigiCert's answer is lost", async () => {
    const runJob = buildQueue();
    digicertFns.reissueCertificate.mockImplementation(
      async ({ onBeforeSubmit }: { onBeforeSubmit: (prepared: object) => Promise<void> }) => {
        await onBeforeSubmit({ metadata: digicertResult.metadata, privateKey: "" });
        throw new InternalServerError({ message: "DigiCert reissue for order 7001 failed (no response)" });
      }
    );

    await expect(runJob({ externalConfiguration: { reissue: true }, csr: "csr" })).resolves.toBeUndefined();

    expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      expect.stringContaining("didn't confirm the reissue")
    );
  });

  test("fails a reissue that DigiCert rejected", async () => {
    const runJob = buildQueue();
    digicertFns.reissueCertificate.mockImplementation(
      async ({ onBeforeSubmit }: { onBeforeSubmit: (prepared: object) => Promise<void> }) => {
        await onBeforeSubmit({ metadata: digicertResult.metadata, privateKey: "" });
        throw new BadRequestError({ message: "DigiCert reissue for order 7001 failed: invalid_order_status" });
      }
    );

    await expect(runJob({ externalConfiguration: { reissue: true }, csr: "csr" })).rejects.toThrow(
      "invalid_order_status"
    );
  });

  test("uses the authorized Application scope on immediate DigiCert attachment for filter reconciliation", async () => {
    const runJob = buildQueue();
    digicertFns.orderCertificate.mockResolvedValue({ ...digicertResult, immediateCertificateId: 50099 });
    digicertFns.fetchAndAttachIssuedCertificate.mockImplementation(
      async ({ onAttachCertificate }: { onAttachCertificate?: (certId: string, tx: unknown) => Promise<boolean> }) => {
        if (onAttachCertificate) await onAttachCertificate("issued-digicert", { tx: true });
        return {
          certificateId: "issued-digicert",
          certificatePem: "",
          replacedCertificateId: "chained-cert"
        };
      }
    );

    await runJob({ applicationId: "app-1" });

    expect(digicertFns.fetchAndAttachIssuedCertificate).toHaveBeenCalledWith(
      expect.objectContaining({ applicationId: "app-1" })
    );
    expect(runJob.certificateRequestDAL.attachCertificateIfUnlinked).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      "issued-digicert",
      { tx: true }
    );
    expect(runJob.certificateDAL.updateById).not.toHaveBeenCalled();
    expect(runJob.pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).toHaveBeenCalledWith({
      certificateId: "issued-digicert",
      applicationId: "app-1"
    });
    expect(runJob.pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).toHaveBeenCalledWith({
      certificateId: "chained-cert",
      applicationId: "app-1"
    });
  });

  test("does not promote an unscoped immediate DigiCert renewal into a predecessor's reassigned Application", async () => {
    const runJob = buildQueue();
    runJob.certificateDAL.findById.mockResolvedValue({
      id: ORIGINAL_CERTIFICATE_ID,
      applicationId: "app-reassigned",
      externalMetadata: { type: CaType.DIGICERT, orderId: ORDER_ID, certificateId: 50001 }
    });
    digicertFns.orderCertificate.mockResolvedValue({ ...digicertResult, immediateCertificateId: 50099 });
    digicertFns.fetchAndAttachIssuedCertificate.mockImplementation(
      async ({ onAttachCertificate }: { onAttachCertificate?: (certId: string, tx: unknown) => Promise<boolean> }) => {
        if (onAttachCertificate) await onAttachCertificate("issued-digicert", { tx: true });
        return {
          certificateId: "issued-digicert",
          certificatePem: "",
          replacedCertificateId: null
        };
      }
    );

    await runJob({});

    expect(runJob.certificateDAL.updateById).not.toHaveBeenCalled();
    expect(runJob.pkiSyncQueue.queuePkiSyncLinkMatchingCertificates).not.toHaveBeenCalled();
  });
});

describe("certificate issuance queue, where a failed renewal stopped", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    digicertFns.orderCertificate.mockResolvedValue(digicertResult);
  });

  test("reports a renewal of a deleted certificate as Infisical's check, not the CA's", async () => {
    const runJob = buildQueue();
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID, deletedAt: new Date() });

    await expect(runJob({})).rejects.toThrow();

    expect(digicertFns.orderCertificate, "the CA is never called").not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        failureStage: CaOperationFailureStage.Infisical
      })
    );
  });

  test("reports a CA disabled in Infisical as Infisical's check, without calling the CA", async () => {
    const runJob = buildQueue();
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "digicert-ca",
      status: CaStatus.DISABLED,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: CaType.DIGICERT }
    });

    await expect(runJob({})).rejects.toThrow("Certificate Authority 'digicert-ca' is disabled");

    expect(digicertFns.orderCertificate, "the CA is never called").not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({ failureStage: CaOperationFailureStage.Infisical })
    );
  });

  test("reports a CA error once the CA has been called as the CA's", async () => {
    const runJob = buildQueue();
    digicertFns.orderCertificate.mockRejectedValue(new BadRequestError({ message: "DigiCert rejected the order" }));

    await expect(runJob({})).rejects.toThrow("DigiCert rejected the order");

    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: CertificateRequestStatus.FAILED, failureStage: CaOperationFailureStage.Ca })
    );
  });
});

describe("certificate issuance queue, a certificate the CA issued but Infisical couldn't attach", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each(Object.keys(orderFns) as (keyof typeof orderFns)[])(
    "reports the attach step, not the CA, for %s",
    async (caType) => {
      const runJob = buildQueue();
      runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
        id: CA_ID,
        name: "external-ca",
        status: CaStatus.ACTIVE,
        projectId: "project-1",
        externalCa: { id: "external-ca-1", type: caType }
      });
      orderFns[caType].orderCertificate.mockResolvedValue({ certificateId: "issued-1", privateKey: "" });
      runJob.certificateRequestService.attachCertificateToRequest.mockRejectedValue(
        new DatabaseError({ name: "Attach certificate to request", error: new Error("connection reset") })
      );

      await runJob({ caType, isRenewal: false, originalCertificateId: undefined }).catch(() => undefined);

      expect(orderFns[caType].orderCertificate, "the CA issued the certificate").toHaveBeenCalled();
      expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          status: CertificateRequestStatus.FAILED,
          failureStage: CaOperationFailureStage.AttachingIssuedCertificate
        })
      );
    }
  );
});

describe("certificate issuance queue, a request approved just before the job runs", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads the request's status from the primary, where approval just set it pending", async () => {
    const runJob = buildQueue();
    const primary = { isPrimary: true };
    runJob.certificateDAL.primaryNode.mockReturnValue(primary);
    digicertFns.orderCertificate.mockResolvedValue(digicertResult);

    await runJob({});

    expect(runJob.certificateRequestDAL.findById).toHaveBeenCalledWith(CERTIFICATE_REQUEST_ID, primary);
    expect(runJob.certificateRequestDAL.findById).not.toHaveBeenCalledWith(CERTIFICATE_REQUEST_ID);
    expect(digicertFns.orderCertificate, "the job still reaches the CA").toHaveBeenCalled();
  });
});

describe("certificate issuance queue, an order with no TTL", () => {
  beforeEach(() => vi.clearAllMocks());

  const DAY_MS = 24 * 60 * 60 * 1000;

  const newOrder = { ttl: undefined, isRenewal: false, originalCertificateId: undefined };

  it("fails a DigiCert order as an Infisical failure instead of sending it without a validity", async () => {
    const runJob = buildQueue();

    await runJob(newOrder).catch(() => undefined);

    expect(digicertFns.orderCertificate).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        failureStage: CaOperationFailureStage.Infisical
      })
    );
  });

  it("sets renewBeforeDays from the issued certificate's whole days, even when the CA backdated it", async () => {
    const runJob = buildQueue({
      certificateProfileDAL: {
        findById: vi.fn().mockResolvedValue(undefined),
        findByIdWithConfigs: vi.fn().mockResolvedValue({ id: "profile-1", apiConfig: null })
      },
      pkiApplicationProfileDAL: {
        findOneByApplicationAndProfile: vi.fn().mockResolvedValue({ apiConfigId: "api-config-1" })
      },
      apiEnrollmentConfigDAL: {
        findById: vi.fn().mockResolvedValue({ autoRenew: true, renewBeforeDays: 30 })
      },
      resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]), insertMany: vi.fn() },
      certificateAlertEventEmitter: { notify: vi.fn() }
    });
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "azure-adcs-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: CaType.AZURE_AD_CS }
    });
    orderFns[CaType.AZURE_AD_CS].orderCertificate.mockResolvedValue({ certificateId: "issued-1", privateKey: "" });
    const now = new Date("2027-03-10T12:00:00Z").getTime();
    vi.useFakeTimers({ now, toFake: ["Date"] });
    runJob.certificateDAL.findById.mockResolvedValue({
      id: "issued-1",
      notBefore: new Date(now - 10 * 60 * 1000),
      notAfter: new Date(now + 20 * DAY_MS - 5 * 60 * 1000),
      renewBeforeDays: null
    });

    try {
      await runJob({ ...newOrder, caType: CaType.AZURE_AD_CS, profileId: "profile-1", applicationId: "app-1" });
    } finally {
      vi.useRealTimers();
    }

    expect(runJob.certificateDAL.updateById).toHaveBeenCalledWith("issued-1", { renewBeforeDays: 19 });
  });
});
