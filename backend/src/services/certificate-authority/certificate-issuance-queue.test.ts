import { BadRequestError, DatabaseError, InternalServerError } from "@app/lib/errors";

import { CaOperationFailureStage } from "../certificate-common/certificate-constants";
import { CertificateRequestStatus } from "../certificate-request/certificate-request-types";
import { CaStatus, CaType } from "./certificate-authority-enums";
import { certificateIssuanceQueueFactory, TIssueCertificateFromProfileJobData } from "./certificate-issuance-queue";
import { ZeroSslCancelOutcome } from "./zerossl/zerossl-certificate-authority-enums";

const digicertFns = {
  orderCertificate: vi.fn(),
  reissueCertificate: vi.fn(),
  cancelReissue: vi.fn(),
  fetchAndAttachIssuedCertificate: vi.fn()
};
const zerosslFns = {
  orderCertificate: vi.fn(),
  cancelOrderBestEffort: vi.fn(),
  provisionAndVerifyCnameDcv: vi.fn()
};

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("./digicert/digicert-certificate-authority-fns", () => ({
  DigiCertCertificateAuthorityFns: () => digicertFns
}));
vi.mock("./zerossl/zerossl-certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./zerossl/zerossl-certificate-authority-fns")>()),
  ZeroSslCertificateAuthorityFns: () => zerosslFns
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
    updateMetadataIfPending: vi.fn().mockResolvedValue(true)
  };
  const certificateRequestService = {
    updateCertificateRequestStatus: vi.fn().mockResolvedValue(undefined),
    attachCertificateToRequest: vi.fn().mockResolvedValue(undefined)
  };

  certificateIssuanceQueueFactory({
    ...stubDeps(),
    queueService,
    certificateAuthorityDAL,
    certificateDAL,
    certificateRequestDAL,
    certificateRequestService,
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
    certificateRequestService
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

describe("certificate issuance queue, ZeroSSL orders", () => {
  const zerosslOrderResult = {
    certificateId: "zerossl-cert-1",
    metadata: {
      zerossl: {
        certificateId: "zerossl-cert-1",
        validityDays: 90 as const,
        orderPlacedAt: "2026-12-08T00:00:00.000Z"
      }
    },
    encryptedPrivateKey: Buffer.from("enc-key"),
    pendingMessage: "Complete domain validation in ZeroSSL for certificate zerossl-cert-1.",
    dcvRecords: [] as Array<{
      provider: string;
      appConnectionId: string;
      hostedZoneId: string;
      zoneName: string;
      fqdn: string;
      target: string;
    }>
  };

  const buildZeroSslQueue = () => {
    const runJob = buildQueue();
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "zerossl-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: CaType.ZEROSSL }
    });
    return runJob;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    zerosslFns.orderCertificate.mockResolvedValue(zerosslOrderResult);
    zerosslFns.cancelOrderBestEffort.mockResolvedValue({ cancelled: true, outcome: ZeroSslCancelOutcome.Cancelled });
  });

  test("places the ZeroSSL order, transitions to pending validation, and stores the pending message", async () => {
    const runJob = buildZeroSslQueue();

    await runJob({ caType: CaType.ZEROSSL, isRenewal: false, originalCertificateId: undefined });

    expect(zerosslFns.orderCertificate).toHaveBeenCalledWith(
      expect.objectContaining({ caId: CA_ID, commonName: "example.com", ttl: "90d" })
    );
    expect(runJob.certificateRequestDAL.transitionToPendingValidation).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      expect.objectContaining({
        encryptedPrivateKey: zerosslOrderResult.encryptedPrivateKey,
        metadata: expect.stringContaining('"certificateId":"zerossl-cert-1"') as string
      })
    );
    expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenLastCalledWith(
      CERTIFICATE_REQUEST_ID,
      zerosslOrderResult.pendingMessage
    );
    expect(zerosslFns.cancelOrderBestEffort).not.toHaveBeenCalled();
  });

  test("cancels the ZeroSSL order best-effort when transitionToPendingValidation returns false", async () => {
    const runJob = buildZeroSslQueue();
    runJob.certificateRequestDAL.transitionToPendingValidation.mockResolvedValueOnce(false);

    await runJob({ caType: CaType.ZEROSSL, isRenewal: false, originalCertificateId: undefined });

    expect(zerosslFns.cancelOrderBestEffort).toHaveBeenCalledWith({
      caId: CA_ID,
      certificateId: "zerossl-cert-1"
    });
  });

  test("cancels the ZeroSSL order best-effort when transitionToPendingValidation throws", async () => {
    const runJob = buildZeroSslQueue();
    runJob.certificateRequestDAL.transitionToPendingValidation.mockRejectedValueOnce(
      new DatabaseError({ error: new Error("db failure"), message: "db failure" })
    );

    await expect(
      runJob({ caType: CaType.ZEROSSL, isRenewal: false, originalCertificateId: undefined })
    ).rejects.toThrow("db failure");

    expect(zerosslFns.cancelOrderBestEffort).toHaveBeenCalledWith({
      caId: CA_ID,
      certificateId: "zerossl-cert-1"
    });
  });

  test("skips duplicate ZeroSSL submission when a restarted worker sees PENDING_VALIDATION", async () => {
    const runJob = buildZeroSslQueue();
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING_VALIDATION
    });

    await runJob({ caType: CaType.ZEROSSL, isRenewal: false, originalCertificateId: undefined });

    expect(zerosslFns.orderCertificate).not.toHaveBeenCalled();
    expect(runJob.certificateRequestDAL.transitionToPendingValidation).not.toHaveBeenCalled();
    expect(runJob.certificateRequestDAL.setPendingMessage).not.toHaveBeenCalled();
  });

  test("automates CNAME DCV and persists challengeTriggered when dcvRecords are returned", async () => {
    const runJob = buildZeroSslQueue();
    const dcvRecords = [
      {
        provider: "cloudflare",
        appConnectionId: "cf-conn-1",
        hostedZoneId: "cf-zone-1",
        zoneName: "example.com",
        fqdn: "_abc.example.com",
        target: "def.comodoca.com"
      }
    ];
    zerosslFns.orderCertificate.mockResolvedValueOnce({
      ...zerosslOrderResult,
      metadata: {
        zerossl: {
          ...zerosslOrderResult.metadata.zerossl,
          dcvRecords,
          challengeTriggered: false
        }
      },
      dcvRecords
    });
    zerosslFns.provisionAndVerifyCnameDcv.mockResolvedValueOnce({
      recordsWritten: true,
      challengeTriggered: true
    });

    await runJob({ caType: CaType.ZEROSSL, isRenewal: false, originalCertificateId: undefined });

    expect(zerosslFns.provisionAndVerifyCnameDcv).toHaveBeenCalledWith(
      expect.objectContaining({
        caId: CA_ID,
        certificateId: "zerossl-cert-1",
        records: dcvRecords
      })
    );
    expect(runJob.certificateRequestDAL.updateMetadataIfPending).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      expect.stringContaining('"challengeTriggered":true')
    );
    expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenLastCalledWith(
      CERTIFICATE_REQUEST_ID,
      expect.stringContaining("DNS CNAME validation triggered")
    );
  });

  test("strips stale dcvRecords and falls back to manual pending message when automated CNAME creation fails", async () => {
    const runJob = buildZeroSslQueue();
    const dcvRecords = [
      {
        provider: "cloudflare",
        appConnectionId: "cf-conn-1",
        hostedZoneId: "cf-zone-1",
        zoneName: "example.com",
        fqdn: "_abc.example.com",
        target: "def.comodoca.com"
      }
    ];
    zerosslFns.orderCertificate.mockResolvedValueOnce({
      ...zerosslOrderResult,
      metadata: {
        zerossl: {
          ...zerosslOrderResult.metadata.zerossl,
          dcvRecords
        }
      },
      dcvRecords
    });
    zerosslFns.provisionAndVerifyCnameDcv.mockResolvedValueOnce({
      recordsWritten: false,
      challengeTriggered: false,
      error: "Cloudflare 403 Forbidden"
    });

    await runJob({ caType: CaType.ZEROSSL, isRenewal: false, originalCertificateId: undefined });

    expect(runJob.certificateRequestDAL.updateMetadataIfPending).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      expect.not.stringContaining("dcvRecords")
    );
    expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenLastCalledWith(
      CERTIFICATE_REQUEST_ID,
      expect.stringContaining("Cloudflare 403 Forbidden")
    );
  });

  test("does not mark placed ZeroSSL order FAILED when post-transition DCV setup throws", async () => {
    const runJob = buildZeroSslQueue();
    const dcvRecords = [
      {
        provider: "cloudflare",
        appConnectionId: "cf-conn-1",
        hostedZoneId: "cf-zone-1",
        zoneName: "example.com",
        fqdn: "_abc.example.com",
        target: "def.comodoca.com"
      }
    ];
    zerosslFns.orderCertificate.mockResolvedValueOnce({
      ...zerosslOrderResult,
      metadata: {
        zerossl: {
          ...zerosslOrderResult.metadata.zerossl,
          dcvRecords
        }
      },
      dcvRecords
    });
    zerosslFns.provisionAndVerifyCnameDcv.mockRejectedValueOnce(new Error("transient KMS outage"));

    await expect(
      runJob({ caType: CaType.ZEROSSL, isRenewal: false, originalCertificateId: undefined })
    ).resolves.toBeUndefined();

    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
    expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenLastCalledWith(
      CERTIFICATE_REQUEST_ID,
      zerosslOrderResult.pendingMessage
    );
  });
});
