import { DelayedError, UnrecoverableError } from "bullmq";

import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError, DatabaseError, InternalServerError } from "@app/lib/errors";

import { CaOperationFailureStage, CertSubjectAlternativeNameType } from "../certificate-common/certificate-constants";
import {
  CaOrderOutcomeUnknownError,
  ExternalCaPendingError,
  RetryableCaError
} from "../certificate-common/certificate-request-errors";
import { EnrollmentType } from "../certificate-profile/certificate-profile-types";
import { CertificateRequestStatus } from "../certificate-request/certificate-request-types";
import { AcmeOrderFinalizedError, AcmeTransientError } from "./acme/acme-certificate-authority-errors";
import { AcmPendingError } from "./aws-acm-public-ca/aws-acm-public-ca-certificate-authority-errors";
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
const cloud = vi.hoisted(() => ({ isCloud: false }));
vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: cloud.isCloud }) };
});
vi.mock("./digicert/digicert-certificate-authority-fns", () => ({
  DigiCertCertificateAuthorityFns: () => digicertFns
}));
vi.mock("./zerossl/zerossl-certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./zerossl/zerossl-certificate-authority-fns")>()),
  ZeroSslCertificateAuthorityFns: () => zerosslFns
}));

const digicertDomainValidation = { validateDomainsBeforeOrder: vi.fn() };
vi.mock("./digicert/digicert-domain-validation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./digicert/digicert-domain-validation")>()),
  digiCertDomainValidationFactory: () => digicertDomainValidation
}));

const acmeFns = { orderCertificate: vi.fn() };

const orderFns = {
  [CaType.AZURE_AD_CS]: { orderCertificate: vi.fn() },
  [CaType.ADCS]: { orderCertificate: vi.fn() },
  [CaType.AWS_ACM_PUBLIC_CA]: { orderCertificate: vi.fn() },
  [CaType.AWS_PCA]: { orderCertificate: vi.fn() },
  [CaType.VENAFI_TPP]: { orderCertificate: vi.fn() },
  [CaType.GCP_CAS]: { orderCertificate: vi.fn() }
};
vi.mock("./acme/acme-certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./acme/acme-certificate-authority-fns")>()),
  AcmeCertificateAuthorityFns: () => acmeFns
}));
vi.mock("./azure-ad-cs/azure-ad-cs-certificate-authority-fns", () => ({
  AzureAdCsCertificateAuthorityFns: () => orderFns[CaType.AZURE_AD_CS]
}));
vi.mock("./adcs/adcs-certificate-authority-fns", () => ({ ADCSCertificateAuthorityFns: () => orderFns[CaType.ADCS] }));
vi.mock("./aws-acm-public-ca/aws-acm-public-ca-certificate-authority-fns", () => ({
  AwsAcmPublicCaCertificateAuthorityFns: () => orderFns[CaType.AWS_ACM_PUBLIC_CA]
}));
vi.mock("./aws-pca/aws-pca-certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./aws-pca/aws-pca-certificate-authority-fns")>()),
  AwsPcaCertificateAuthorityFns: () => orderFns[CaType.AWS_PCA]
}));
vi.mock("./venafi-tpp/venafi-tpp-certificate-authority-fns", () => ({
  VenafiTppCertificateAuthorityFns: () => orderFns[CaType.VENAFI_TPP]
}));
vi.mock("./gcp-cas/gcp-cas-certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gcp-cas/gcp-cas-certificate-authority-fns")>()),
  GcpCasCertificateAuthorityFns: () => orderFns[CaType.GCP_CAS]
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
  let runJob:
    | ((job: {
        data: TIssueCertificateFromProfileJobData;
        moveToDelayed: unknown;
        updateData: unknown;
        token?: string;
        attemptsMade?: number;
        opts?: { attempts: number };
      }) => Promise<void>)
    | undefined;
  const queueService = {
    start: vi.fn((_queue: string, handler: (job: unknown, token?: string) => Promise<void>) => {
      runJob = (job) => handler(job, job.token);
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
    countByApplication: vi.fn().mockResolvedValue(0),
    countByProfileWithoutApplication: vi.fn().mockResolvedValue(0),
    findById: vi.fn().mockResolvedValue({
      id: ORIGINAL_CERTIFICATE_ID,
      externalMetadata: { type: CaType.DIGICERT, orderId: ORDER_ID, certificateId: 50001 }
    })
  };
  const certificateRequestDAL = {
    findById: vi.fn().mockResolvedValue({ id: CERTIFICATE_REQUEST_ID, status: CertificateRequestStatus.PENDING }),
    setPendingMessage: vi.fn(),
    transitionToPendingValidation: vi.fn().mockResolvedValue(true),
    saveExternalCaResumeState: vi.fn().mockResolvedValue({}),
    attachCertificateIfUnlinked: vi.fn().mockResolvedValue({ id: CERTIFICATE_REQUEST_ID }),
    updateMetadataIfPending: vi.fn().mockResolvedValue(true)
  };
  const kmsDataKeyService = { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") };
  const kmsKeyService = {
    encryptWithKmsKey: vi.fn().mockResolvedValue(async ({ plainText }: { plainText: Buffer }) => ({
      cipherTextBlob: Buffer.from(`enc:${plainText.toString()}`)
    })),
    decryptWithKmsKey: vi
      .fn()
      .mockResolvedValue(async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
        Buffer.from(cipherTextBlob.toString().replace("enc:", ""))
      )
  };
  const moveToDelayed = vi.fn();
  const updateData = vi.fn();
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
    kmsDataKeyService,
    kmsKeyService,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateAlertEventEmitter: { notify: vi.fn() },
    projectDAL: { findById: vi.fn().mockResolvedValue({ orgId: "org-1" }) },
    telemetryService: { sendPostHogEvents: vi.fn() },
    ...extraDeps
  } as unknown as Parameters<typeof certificateIssuanceQueueFactory>[0]);

  const run = (
    data: Partial<TIssueCertificateFromProfileJobData>,
    token?: string,
    jobOpts?: { attemptsMade: number; attempts: number }
  ) =>
    runJob!({
      moveToDelayed,
      updateData,
      token,
      ...(jobOpts && { attemptsMade: jobOpts.attemptsMade, opts: { attempts: jobOpts.attempts } }),
      data: {
        certificateId: "renewal-1",
        caId: CA_ID,
        caType: CaType.DIGICERT,
        commonName: "example.com",
        altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "example.com" }],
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
    moveToDelayed,
    updateData,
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

describe("certificate issuance queue, DigiCert domain validation DigiCert hasn't confirmed yet", () => {
  const NOT_CONFIRMED =
    "DigiCert hadn't confirmed the persistent DNS TXT record for example.com yet, so the order waits for DigiCert to recheck it";

  beforeEach(() => {
    vi.clearAllMocks();
    digicertDomainValidation.validateDomainsBeforeOrder.mockResolvedValue({
      failures: [NOT_CONFIRMED],
      unconfirmedDomainIds: { "example.com": 5 }
    });
    digicertFns.orderCertificate.mockImplementation(
      async ({ onBeforeOrder }: { onBeforeOrder: (order: object) => Promise<void> }) => {
        await onBeforeOrder({ dnsNames: ["example.com"] });
        return digicertResult;
      }
    );
  });

  test("saves the domain id and rechecks in 30 seconds instead of placing the order", async () => {
    const runJob = buildQueue();

    await expect(runJob({ isRenewal: false, originalCertificateId: undefined }, "lock-token")).rejects.toBeInstanceOf(
      DelayedError
    );

    expect(runJob.certificateRequestDAL.saveExternalCaResumeState).toHaveBeenCalledWith(CERTIFICATE_REQUEST_ID, {
      metadataPatch: { digicertDcv: { domainIds: { "example.com": 5 }, waitStartedAt: expect.any(String) as string } }
    });
    const [[delayedUntil]] = runJob.moveToDelayed.mock.calls as [[number]];
    expect(delayedUntil - Date.now()).toBeGreaterThan(25_000);
    expect(runJob.certificateRequestDAL.transitionToPendingValidation).not.toHaveBeenCalled();
  });

  test("rechecks only the saved domain on the next run", async () => {
    const runJob = buildQueue();
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING,
      metadata: JSON.stringify({
        digicertDcv: { domainIds: { "example.com": 5 }, waitStartedAt: new Date().toISOString() }
      })
    });

    await expect(runJob({ isRenewal: false, originalCertificateId: undefined }, "lock-token")).rejects.toBeInstanceOf(
      DelayedError
    );

    expect(digicertDomainValidation.validateDomainsBeforeOrder).toHaveBeenCalledWith(
      expect.objectContaining({ recheckDomainIds: { "example.com": 5 } })
    );
  });

  test("places the order with the note once the recheck window is over", async () => {
    const runJob = buildQueue();
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING,
      metadata: JSON.stringify({
        digicertDcv: { domainIds: { "example.com": 5 }, waitStartedAt: new Date(Date.now() - 170_000).toISOString() }
      })
    });

    await runJob({ isRenewal: false, originalCertificateId: undefined }, "lock-token");

    expect(runJob.moveToDelayed).not.toHaveBeenCalled();
    expect(runJob.certificateRequestDAL.transitionToPendingValidation).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      expect.objectContaining({ metadata: expect.stringContaining(NOT_CONFIRMED) as string })
    );
  });
});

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

describe("certificate issuance queue, an application at its certificate cap", () => {
  const licenseService = new FakeLicenseService().setPlan("org-1", { pkiCertificatesPerApplicationLimit: 1 });

  beforeEach(() => {
    vi.clearAllMocks();
    cloud.isCloud = true;
    digicertFns.orderCertificate.mockResolvedValue(digicertResult);
  });

  afterEach(() => {
    cloud.isCloud = false;
  });

  test("fails the request without calling the CA once the application filled while the job waited", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);

    await expect(
      runJob({ applicationId: "app-1", isRenewal: false, originalCertificateId: undefined })
    ).rejects.toThrow("maximum of 1 active certificates");

    expect(digicertFns.orderCertificate, "the CA is never called").not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: CertificateRequestStatus.FAILED })
    );
  });

  test("refuses an order still waiting on DigiCert domain validation once the application filled", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING,
      metadata: JSON.stringify({
        digicertDcv: { domainIds: { "example.com": 5 }, waitStartedAt: new Date().toISOString() }
      })
    });

    await expect(
      runJob({ applicationId: "app-1", isRenewal: false, originalCertificateId: undefined }, "lock-token")
    ).rejects.toThrow("maximum of 1 active certificates");

    expect(digicertFns.orderCertificate, "the order is never placed").not.toHaveBeenCalled();
  });

  test("a DigiCert order already handed to its poller is not failed on restart once the application filled", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING_VALIDATION
    });

    await runJob({ applicationId: "app-1", isRenewal: false, originalCertificateId: undefined }).catch(() => undefined);

    expect(runJob.certificateDAL.countByApplication).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: CertificateRequestStatus.FAILED })
    );
  });

  test("a ZeroSSL order already in validation is left alone on restart once the application filled", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "zerossl-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: CaType.ZEROSSL }
    });
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING_VALIDATION
    });

    await runJob({ applicationId: "app-1", isRenewal: false, originalCertificateId: undefined });

    expect(zerosslFns.orderCertificate).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: CertificateRequestStatus.FAILED })
    );
  });

  test("orders from the CA while the application has room", async () => {
    const runJob = buildQueue({ licenseService });

    await runJob({ applicationId: "app-1", isRenewal: false, originalCertificateId: undefined });

    expect(runJob.certificateDAL.countByApplication).toHaveBeenCalledWith("project-1", "app-1", undefined);
    expect(digicertFns.orderCertificate).toHaveBeenCalled();
  });

  const originalCertificate = (notAfter: Date) => ({
    id: ORIGINAL_CERTIFICATE_ID,
    externalMetadata: { type: CaType.DIGICERT, orderId: ORDER_ID, certificateId: 50001 },
    status: "active",
    notAfter
  });

  test("renews a certificate that still counts in a full application without counting it", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);
    runJob.certificateDAL.findById.mockResolvedValue(originalCertificate(new Date(Date.now() + 86_400_000)));

    await runJob({ applicationId: "app-1" });

    expect(runJob.certificateDAL.countByApplication).not.toHaveBeenCalled();
    expect(digicertFns.orderCertificate).toHaveBeenCalled();
  });

  test("refuses a renewal whose original no longer counts once the application filled", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);
    runJob.certificateDAL.findById.mockResolvedValue(originalCertificate(new Date(Date.now() - 1000)));

    await expect(runJob({ applicationId: "app-1" })).rejects.toThrow("maximum of 1 active certificates");

    expect(digicertFns.orderCertificate, "the CA is never called").not.toHaveBeenCalled();
  });

  test("renews an original already renewed to a live successor in a full application without counting it", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);
    const live = new Date(Date.now() + 86_400_000);
    runJob.certificateDAL.findById.mockImplementation(async (id: string) =>
      id === ORIGINAL_CERTIFICATE_ID
        ? { ...originalCertificate(live), renewedByCertificateId: "successor-cert" }
        : { ...originalCertificate(live), id: "successor-cert" }
    );

    await runJob({ applicationId: "app-1" });

    expect(runJob.certificateDAL.countByApplication).not.toHaveBeenCalled();
    expect(digicertFns.orderCertificate).toHaveBeenCalled();
  });

  test("refuses a renewal of an original whose successor no longer counts once the application filled", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);
    runJob.certificateDAL.findById.mockImplementation(async (id: string) =>
      id === ORIGINAL_CERTIFICATE_ID
        ? { ...originalCertificate(new Date(Date.now() + 86_400_000)), renewedByCertificateId: "successor-cert" }
        : { ...originalCertificate(new Date(Date.now() - 1000)), id: "successor-cert" }
    );

    await expect(runJob({ applicationId: "app-1" })).rejects.toThrow("maximum of 1 active certificates");

    expect(digicertFns.orderCertificate, "the CA is never called").not.toHaveBeenCalled();
  });

  test("refuses a certificate with no application once its profile holds the cap outside an application", async () => {
    const runJob = buildQueue({ licenseService });
    runJob.certificateDAL.countByProfileWithoutApplication.mockResolvedValue(1);

    await expect(
      runJob({ profileId: "profile-1", isRenewal: false, originalCertificateId: undefined })
    ).rejects.toThrow("This certificate profile already holds the maximum of 1 active certificates");

    expect(runJob.certificateDAL.countByProfileWithoutApplication).toHaveBeenCalledWith(
      "project-1",
      "profile-1",
      undefined
    );
    expect(digicertFns.orderCertificate, "the CA is never called").not.toHaveBeenCalled();
  });

  test("fails the request with a readable error when the CA's project was deleted while the job waited", async () => {
    const runJob = buildQueue({ licenseService, projectDAL: { findById: vi.fn().mockResolvedValue(undefined) } });

    await expect(
      runJob({ applicationId: "app-1", isRenewal: false, originalCertificateId: undefined })
    ).rejects.toThrow("The project for this certificate authority was deleted");

    expect(digicertFns.orderCertificate, "the CA is never called").not.toHaveBeenCalled();
  });

  test("an AWS ACM new order that ACM accepted is not refused on retry once the application filled", async () => {
    const runJob = buildQueue({ licenseService });
    const order = orderFns[CaType.AWS_ACM_PUBLIC_CA].orderCertificate;
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "acm-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: CaType.AWS_ACM_PUBLIC_CA }
    });
    order.mockImplementationOnce(async ({ onOrderAccepted }: { onOrderAccepted: () => Promise<void> }) => {
      await onOrderAccepted();
      throw new RetryableCaError("AWS Certificate Manager failed with a temporary error");
    });
    const newOrder = {
      applicationId: "app-1",
      caType: CaType.AWS_ACM_PUBLIC_CA,
      isRenewal: false,
      originalCertificateId: undefined
    };

    await expect(runJob(newOrder, "lock-token", { attemptsMade: 0, attempts: 30 })).rejects.toBeInstanceOf(
      RetryableCaError
    );
    expect(runJob.updateData).toHaveBeenCalledWith(expect.objectContaining({ acmOrderAccepted: true }));

    runJob.certificateDAL.countByApplication.mockClear();
    runJob.certificateDAL.countByApplication.mockResolvedValue(1);
    order.mockRejectedValueOnce(new AcmPendingError("AWS ACM is still validating"));

    await expect(
      runJob({ ...newOrder, acmOrderAccepted: true }, "lock-token", { attemptsMade: 1, attempts: 30 })
    ).rejects.toBeInstanceOf(AcmPendingError);
    expect(runJob.certificateDAL.countByApplication, "the retry is not counted again").not.toHaveBeenCalled();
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

const WAIT_LIMIT_MS = 60_000;
const ARN = "arn:pca/certificate/1";
const GCP_POOL = "projects/p/locations/l/caPools/pool";
const GCP_CERTIFICATE_NAME = `${GCP_POOL}/certificates/infisical-${CERTIFICATE_REQUEST_ID}`;

type TSubmit = (submission: object) => Promise<void>;

const attachableDeps = () => ({ resourceMetadataDAL: { find: vi.fn().mockResolvedValue([]), insertMany: vi.fn() } });

// Keeps one request row. Reads return a copy of it, and saves change it as the DAL does: only while the request is
// pending and the guarded metadata path holds the expected value, replacing each top-level metadata key the patch has.
const fakeRequestRow = (
  runJob: ReturnType<typeof buildQueue>,
  {
    metadata = {},
    encryptedPrivateKey,
    createdAt
  }: { metadata?: Record<string, unknown>; encryptedPrivateKey?: Buffer; createdAt?: Date } = {}
) => {
  const row = { status: CertificateRequestStatus.PENDING, metadata, encryptedPrivateKey };
  runJob.certificateRequestDAL.findById.mockImplementation(async () => ({
    id: CERTIFICATE_REQUEST_ID,
    status: row.status,
    createdAt,
    metadata: JSON.stringify(row.metadata),
    encryptedPrivateKey: row.encryptedPrivateKey
  }));
  runJob.certificateRequestDAL.saveExternalCaResumeState.mockImplementation(
    async (
      _id: string,
      save: {
        metadataPatch: Record<string, unknown>;
        encryptedPrivateKey?: Buffer;
        onlyIfMetadataPath?: { path: string; is: string | null };
      }
    ) => {
      if (row.status !== CertificateRequestStatus.PENDING) return null;
      if (save.onlyIfMetadataPath) {
        const stored = save.onlyIfMetadataPath.path
          .split(".")
          .reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], row.metadata);
        if ((stored ?? null) !== save.onlyIfMetadataPath.is) return null;
      }
      row.metadata = {
        ...row.metadata,
        ...(JSON.parse(JSON.stringify(save.metadataPatch)) as Record<string, unknown>)
      };
      if (save.encryptedPrivateKey) row.encryptedPrivateKey = save.encryptedPrivateKey;
      return { id: CERTIFICATE_REQUEST_ID };
    }
  );
  return row;
};

const issuesFromGcpCas = async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
  await onSubmitted({ sentToPool: GCP_POOL });
  await onSubmitted({ sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME });
  return { certificateId: "issued-1" };
};

const EXTERNAL_CA_CASES = [
  {
    caType: CaType.AWS_PCA,
    key: "awsPca",
    submissions: [{ privateKey: "PEM" }, { certificateArn: ARN }],
    saved: { certificateArn: ARN }
  },
  {
    caType: CaType.VENAFI_TPP,
    key: "venafiTpp",
    submissions: [{ privateKey: "PEM" }, { certificateDN: "\\VED\\web" }],
    saved: { certificateDN: "\\VED\\web" }
  },
  {
    caType: CaType.AZURE_AD_CS,
    key: "azureAdCs",
    submissions: [{ privateKey: "PEM" }, { requestId: "42" }],
    saved: { requestId: "42" }
  },
  {
    caType: CaType.GCP_CAS,
    key: "gcpCas",
    submissions: [
      { privateKey: "PEM", sentToPool: GCP_POOL },
      { sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME }
    ],
    saved: { sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME }
  }
];

describe("certificate issuance queue, an external CA that has not issued yet", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.useRealTimers());

  const stillPending = () =>
    new ExternalCaPendingError({
      message: "Waiting for the CA",
      timeoutMessage: "The CA did not issue in time",
      waitLimitMs: WAIT_LIMIT_MS
    });

  const setup = (caType: CaType, requestRow: Record<string, unknown> = {}, extraDeps: Record<string, unknown> = {}) => {
    const runJob = buildQueue(extraDeps);
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "external-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: caType }
    });
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING,
      ...requestRow
    });
    const order = orderFns[caType as keyof typeof orderFns].orderCertificate;
    const run = (token?: string) => runJob({ caType, isRenewal: false, originalCertificateId: undefined }, token);
    return { runJob, order, run };
  };

  const submitThenPending = async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
    await onSubmitted({ certificateArn: ARN });
    throw stillPending();
  };

  const savedRow = (key: string, savedOrder: object, waitStartedAt: Date) => ({
    metadata: JSON.stringify({ [key]: { ...savedOrder, waitStartedAt: waitStartedAt.toISOString() } }),
    encryptedPrivateKey: Buffer.from("enc:PEM")
  });

  test.each(EXTERNAL_CA_CASES)(
    "saves the order before checking $caType, then reschedules the job instead of failing the request",
    async ({ caType, key, submissions, saved }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { runJob, order, run } = setup(caType);
      order.mockImplementation(async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
        for (const submission of submissions) {
          // eslint-disable-next-line no-await-in-loop
          await onSubmitted(submission);
          vi.setSystemTime(Date.now() + 5_000);
        }
        throw stillPending();
      });

      await expect(run("lock-token")).rejects.toBeInstanceOf(DelayedError);

      const saves = runJob.certificateRequestDAL.saveExternalCaResumeState.mock.calls as unknown as [
        string,
        { metadataPatch: Record<string, { waitStartedAt: string }>; encryptedPrivateKey?: Buffer }
      ][];
      expect(saves[0][1].encryptedPrivateKey, "the key is saved encrypted").toEqual(Buffer.from("enc:PEM"));
      expect(saves.at(-1)![1].metadataPatch[key]).toMatchObject(saved);
      expect(
        Date.parse(saves.at(-1)![1].metadataPatch[key].waitStartedAt),
        "the wait clock starts when the CA accepts the order, not when the key was saved"
      ).toBe(Date.parse(saves[0][1].metadataPatch[key].waitStartedAt) + 5_000);
      expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenCalledWith(
        CERTIFICATE_REQUEST_ID,
        "Waiting for the CA"
      );
      expect(runJob.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "lock-token");
      expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
    }
  );

  test.each(EXTERNAL_CA_CASES)(
    "keeps a renewal's link to its original in every saved $caType order",
    async ({ caType, key, submissions }) => {
      const { runJob, order } = setup(caType);
      runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID });
      order.mockImplementation(async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
        for (const submission of submissions) {
          // eslint-disable-next-line no-await-in-loop
          await onSubmitted(submission);
        }
        throw stillPending();
      });

      await expect(
        runJob({ caType, isRenewal: true, originalCertificateId: ORIGINAL_CERTIFICATE_ID }, "lock-token")
      ).rejects.toBeInstanceOf(DelayedError);

      const saves = runJob.certificateRequestDAL.saveExternalCaResumeState.mock.calls as unknown as [
        string,
        { metadataPatch: Record<string, object> }
      ][];
      expect(saves.length).toBeGreaterThan(0);
      for (const [, { metadataPatch }] of saves) {
        expect(metadataPatch[key]).toMatchObject({ isRenewal: true, originalCertificateId: ORIGINAL_CERTIFICATE_ID });
      }
    }
  );

  test.each(EXTERNAL_CA_CASES)(
    "passes $caType the saved order and the saved key, and skips the start-of-issuance writes",
    async ({ caType, key, saved }) => {
      const { runJob, order, run } = setup(caType, savedRow(key, saved, new Date()));
      order.mockResolvedValue({ certificateId: "issued-1" });

      await run("lock-token").catch(() => undefined);

      expect(order).toHaveBeenCalledWith(expect.objectContaining({ resume: { ...saved, privateKey: "PEM" } }));
      expect(runJob.certificateRequestDAL.setPendingMessage).not.toHaveBeenCalledWith(
        CERTIFICATE_REQUEST_ID,
        "Starting certificate issuance"
      );
      expect(runJob.certificateRequestService.attachCertificateToRequest).toHaveBeenCalled();
    }
  );

  test.each([
    { when: "the wait limit has passed", waitStartedAt: new Date(Date.now() - 2 * WAIT_LIMIT_MS), token: "lock-token" },
    { when: "the job has no lock token to reschedule with", waitStartedAt: new Date(), token: undefined }
  ])("fails the request with the CA's timeout message instead of rescheduling when $when", async (testCase) => {
    const { runJob, order, run } = setup(
      CaType.AWS_PCA,
      savedRow("awsPca", { certificateArn: ARN }, testCase.waitStartedAt)
    );
    order.mockRejectedValue(stillPending());

    await expect(run(testCase.token)).rejects.toThrow("The CA did not issue in time");

    expect(runJob.moveToDelayed).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: CertificateRequestStatus.FAILED })
    );
  });

  test("ends the job without failing the request when the save right before the Google Cloud CA Service create finds it cancelled", async () => {
    const { runJob, order, run } = setup(CaType.GCP_CAS);
    const row = fakeRequestRow(runJob);
    const created = vi.fn();
    order.mockImplementation(async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
      row.status = CertificateRequestStatus.FAILED;
      await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
      created();
    });

    await expect(run("lock-token")).rejects.toBeInstanceOf(UnrecoverableError);

    expect(created).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test("resends a Google Cloud CA Service create an earlier run sent, as the owner of that send", async () => {
    const { runJob, order, run } = setup(
      CaType.GCP_CAS,
      savedRow("gcpCas", { sentToPool: GCP_POOL }, new Date()),
      attachableDeps()
    );
    fakeRequestRow(runJob, {
      metadata: { gcpCas: { sentToPool: GCP_POOL, waitStartedAt: new Date().toISOString() } },
      encryptedPrivateKey: Buffer.from("enc:PEM")
    });
    order.mockImplementation(issuesFromGcpCas);

    await run("lock-token");

    expect(order).toHaveBeenCalledWith(
      expect.objectContaining({ resume: { sentToPool: GCP_POOL, privateKey: "PEM" } })
    );
    expect(runJob.certificateRequestService.attachCertificateToRequest).toHaveBeenCalledWith(
      expect.objectContaining({ certificateId: "issued-1" })
    );
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test("starts the Google Cloud CA Service read-back wait when this run saves the certificate name, not when an earlier run sent the create", async () => {
    const sentLongAgo = new Date(Date.now() - 2 * WAIT_LIMIT_MS);
    const { runJob, order, run } = setup(CaType.GCP_CAS, savedRow("gcpCas", { sentToPool: GCP_POOL }, sentLongAgo));
    order.mockImplementation(async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
      await onSubmitted({ sentToPool: GCP_POOL });
      await onSubmitted({ sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME });
      throw stillPending();
    });

    await expect(run("lock-token")).rejects.toBeInstanceOf(DelayedError);

    const saves = runJob.certificateRequestDAL.saveExternalCaResumeState.mock.calls as unknown as [
      string,
      { metadataPatch: Record<string, { waitStartedAt: string }> }
    ][];
    expect(Date.parse(saves.at(-1)![1].metadataPatch.gcpCas.waitStartedAt)).toBeGreaterThan(
      sentLongAgo.getTime() + WAIT_LIMIT_MS
    );
    expect(runJob.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "lock-token");
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test("ends the job without failing the request when the save finds the request cancelled meanwhile", async () => {
    const { runJob, order, run } = setup(CaType.AWS_PCA);
    runJob.certificateRequestDAL.saveExternalCaResumeState.mockResolvedValue(null);
    order.mockImplementation(submitThenPending);

    await expect(run("lock-token")).rejects.toBeInstanceOf(UnrecoverableError);

    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
  });
});

describe("certificate issuance queue, overlapping runs of one Google Cloud CA Service request", () => {
  const order = orderFns[CaType.GCP_CAS].orderCertificate;
  beforeEach(() => {
    vi.clearAllMocks();
    order.mockReset();
  });
  afterEach(() => order.mockReset());

  const OTHER_POOL = "projects/p/locations/europe-west1/caPools/other-pool";
  const REQUESTED_AT = new Date("2026-12-01T10:00:00Z");
  const TURNED_AWAY = "Google Cloud CA Service turned the certificate request away for now (HTTP 429).";
  const NOT_CONFIRMED = "Google Cloud CA Service didn't confirm the certificate request (HTTP 503).";
  const CLAIMED_BY_ANOTHER_RUN =
    "Another attempt was already sending the certificate request to Google Cloud CA Service, so this attempt didn't send it.";

  type TOrder = { resume?: { sentToPool?: string; privateKey?: string }; onSubmitted: TSubmit };

  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  // As gcpCasFns.orderCertificate does on an Enterprise pool: it refuses a create an earlier run sent to another pool,
  // saves the claim before the create and the certificate name after it. Google keeps one certificate per pool for
  // the certificateId Infisical derives from the request, so a second create in the same pool issues nothing new.
  const orderAsGcpCasWould =
    (pool: string, issuedIn: Set<string>) =>
    async ({ resume, onSubmitted }: TOrder) => {
      if (resume?.sentToPool && resume.sentToPool !== pool) {
        throw new BadRequestError({
          message: `An earlier attempt sent the certificate request to CA pool '${resume.sentToPool}'.`
        });
      }
      await onSubmitted({ sentToPool: pool, ...(!resume?.privateKey && { privateKey: "PEM" }) });
      issuedIn.add(pool);
      await onSubmitted({
        sentToPool: pool,
        certificateName: `${pool}/certificates/infisical-${CERTIFICATE_REQUEST_ID}`
      });
      return { certificateId: "issued-1" };
    };

  const setup = ({ renewal = false }: { renewal?: boolean } = {}) => {
    const runJob = buildQueue(attachableDeps());
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "external-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: CaType.GCP_CAS }
    });
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID, commonName: "example.com" });
    const row = fakeRequestRow(runJob, { createdAt: REQUESTED_AT });
    const run = (token: string, attemptsMade = 0) =>
      runJob(
        {
          caType: CaType.GCP_CAS,
          isRenewal: renewal,
          originalCertificateId: renewal ? ORIGINAL_CERTIFICATE_ID : undefined
        },
        token,
        { attemptsMade, attempts: 3 }
      );
    return { runJob, row, run };
  };

  test("lets only one of two runs that read the request together send the create, and retries the other", async () => {
    const { runJob, row, run } = setup();
    const created = vi.fn();
    order.mockImplementation(async ({ onSubmitted }: TOrder) => {
      await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
      created();
      await onSubmitted({ sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME });
      return { certificateId: "issued-1" };
    });

    const outcomes = await Promise.allSettled([run("lock-a"), run("lock-b")]);

    expect(created, "Google is asked to issue once").toHaveBeenCalledTimes(1);
    expect(outcomes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    expect(refused?.reason, "the run that lost the claim retries later instead of ending the job").toBeInstanceOf(
      RetryableCaError
    );
    expect(row.metadata.gcpCas).toMatchObject({ sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME });
    expect(runJob.certificateRequestService.attachCertificateToRequest).toHaveBeenCalledTimes(1);
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test("keeps the request pending when another run claimed the create first, so a later run finishes from that claim", async () => {
    const { runJob, run } = setup();
    const issuedIn = new Set<string>();
    const lateRunRead = deferred();
    const lateRunSaves = deferred();
    const ownerClaimed = deferred();
    const ownerSends = deferred();
    const sentByLateRun = vi.fn();
    order
      .mockImplementationOnce(async ({ onSubmitted }: TOrder) => {
        lateRunRead.resolve();
        await lateRunSaves.promise;
        await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
        sentByLateRun();
        return { certificateId: "issued-2" };
      })
      .mockImplementationOnce(async ({ onSubmitted }: TOrder) => {
        await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
        ownerClaimed.resolve();
        await ownerSends.promise;
        issuedIn.add(GCP_POOL);
        throw new RetryableCaError(NOT_CONFIRMED);
      })
      .mockImplementationOnce(orderAsGcpCasWould(GCP_POOL, issuedIn));

    const lateRun = run("lock-late").catch((caught: unknown) => caught);
    await lateRunRead.promise;
    const owner = run("lock-owner").catch((caught: unknown) => caught);
    await ownerClaimed.promise;
    lateRunSaves.resolve();
    const lateRunFailure = await lateRun;

    expect(sentByLateRun, "the run that lost the claim doesn't ask Google").not.toHaveBeenCalled();
    expect(lateRunFailure).toBeInstanceOf(RetryableCaError);
    expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      `Retrying shortly: ${CLAIMED_BY_ANOTHER_RUN}`
    );
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();

    ownerSends.resolve();
    expect(await owner).toBeInstanceOf(RetryableCaError);
    await run("lock-retry", 1);

    expect([...issuedIn]).toEqual([GCP_POOL]);
    expect(runJob.certificateRequestService.attachCertificateToRequest).toHaveBeenCalledWith(
      expect.objectContaining({ certificateId: "issued-1" })
    );
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test("drops the claim when the run that made it clears it, so the next run sends the create again", async () => {
    const { runJob, run } = setup();
    const issuedIn = new Set<string>();
    order
      .mockImplementationOnce(async ({ onSubmitted }: TOrder) => {
        await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
        await onSubmitted({});
        throw new RetryableCaError(TURNED_AWAY);
      })
      .mockImplementationOnce(orderAsGcpCasWould(OTHER_POOL, issuedIn));

    await expect(run("lock-a")).rejects.toThrow(TURNED_AWAY);
    await run("lock-b", 1);

    expect([...issuedIn], "nothing was issued, so the CA's new pool may issue").toEqual([OTHER_POOL]);
    expect(runJob.certificateRequestService.attachCertificateToRequest).toHaveBeenCalledWith(
      expect.objectContaining({ certificateId: "issued-1" })
    );
  });

  // The first run claims the create and Google turns every send away. Meanwhile a second delivery of the job starts
  // from that claim, saves, sends, and Google issues without answering. The steps run in the order given.
  type TOverlapStep = "ownerClears" | "resumedRunSaves" | "resumedRunSends";
  const runOverlapping = async (
    run: ReturnType<typeof setup>["run"],
    row: ReturnType<typeof setup>["row"],
    steps: TOverlapStep[] = ["resumedRunSaves", "resumedRunSends", "ownerClears"]
  ) => {
    const issuedIn = new Set<string>();
    const ownerClaimed = deferred();
    const resumedRunRead = deferred();
    const go = { ownerClears: deferred(), resumedRunSaves: deferred(), resumedRunSends: deferred() };
    const done = { ownerClears: deferred(), resumedRunSaves: deferred(), resumedRunSends: deferred() };
    let markAfterSend: unknown;
    order
      .mockImplementationOnce(async ({ onSubmitted }: TOrder) => {
        await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
        ownerClaimed.resolve();
        await go.ownerClears.promise;
        await onSubmitted({});
        done.ownerClears.resolve();
        throw new RetryableCaError(TURNED_AWAY);
      })
      .mockImplementationOnce(async ({ resume, onSubmitted }: TOrder) => {
        resumedRunRead.resolve();
        await go.resumedRunSaves.promise;
        await onSubmitted({ sentToPool: resume?.sentToPool });
        done.resumedRunSaves.resolve();
        await go.resumedRunSends.promise;
        issuedIn.add(resume!.sentToPool!);
        markAfterSend = (row.metadata.gcpCas as { sentToPool?: string } | undefined)?.sentToPool;
        done.resumedRunSends.resolve();
        throw new RetryableCaError(NOT_CONFIRMED);
      });

    const owner = run("lock-a").catch((caught: unknown) => caught);
    await ownerClaimed.promise;
    const resumedRun = run("lock-b").catch((caught: unknown) => caught);
    await resumedRunRead.promise;
    for (const step of steps) {
      go[step].resolve();
      // eslint-disable-next-line no-await-in-loop
      await done[step].promise;
    }
    expect(await resumedRun).toBeInstanceOf(RetryableCaError);
    return { issuedIn, ownerFailure: await owner, markAfterSend };
  };

  test("gives the claim to the run that resumed it, so a run that read the request before the claim can't claim it again", async () => {
    const { row, run } = setup();
    const staleRunRead = deferred();
    const staleRunSaves = deferred();
    const sentByStaleRun = vi.fn();
    order.mockImplementationOnce(async ({ onSubmitted }: TOrder) => {
      staleRunRead.resolve();
      await staleRunSaves.promise;
      await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
      sentByStaleRun();
      return { certificateId: "issued-2" };
    });
    const staleRun = run("lock-stale").catch((caught: unknown) => caught);
    await staleRunRead.promise;

    const { ownerFailure } = await runOverlapping(run, row);
    staleRunSaves.resolve();

    expect(ownerFailure).toBeInstanceOf(RetryableCaError);
    expect(await staleRun).toBeInstanceOf(RetryableCaError);
    expect(sentByStaleRun).not.toHaveBeenCalled();
  });

  test.each([
    ["before the resumed run saves", ["ownerClears", "resumedRunSaves", "resumedRunSends"]],
    ["between the resumed run's save and its send", ["resumedRunSaves", "ownerClears", "resumedRunSends"]],
    ["after the resumed run sent", ["resumedRunSaves", "resumedRunSends", "ownerClears"]]
  ] as [string, TOverlapStep[]][])(
    "keeps the claim a resumed run sent under when the run Google turned away clears %s, so a repointed CA issues no second certificate",
    async (_label, steps) => {
      const { row, run } = setup();

      const { issuedIn, ownerFailure, markAfterSend } = await runOverlapping(run, row, steps);

      expect(ownerFailure, "the first run ends with its own failure").toBeInstanceOf(RetryableCaError);
      expect((ownerFailure as Error).message).toBe(TURNED_AWAY);
      expect(markAfterSend, "the send that may have issued is marked").toBe(GCP_POOL);
      expect(row.metadata.gcpCas).toMatchObject({ sentToPool: GCP_POOL });

      order.mockImplementationOnce(orderAsGcpCasWould(OTHER_POOL, issuedIn));
      await run("lock-c", 1).catch(() => undefined);

      expect([...issuedIn], "Google holds one certificate for the request").toEqual([GCP_POOL]);
      expect(row.metadata.gcpCas).toMatchObject({ sentToPool: GCP_POOL });
    }
  );

  test("keeps the claim a later run sent under when the run Google turned away clears, so a renewal finishes though its original was renewed since", async () => {
    const { runJob, row, run } = setup({ renewal: true });

    const { issuedIn } = await runOverlapping(run, row);
    runJob.certificateDAL.findById.mockImplementation(async (id: string) =>
      id === ORIGINAL_CERTIFICATE_ID
        ? { id, commonName: "example.com", renewedByCertificateId: "successor-1" }
        : { id, createdAt: new Date(REQUESTED_AT.getTime() + 5_000) }
    );
    order.mockImplementationOnce(orderAsGcpCasWould(GCP_POOL, issuedIn));
    await run("lock-c", 1);

    expect([...issuedIn], "Google holds one certificate for the request").toEqual([GCP_POOL]);
    expect(row.metadata.gcpCas).toMatchObject({ sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME });
    expect(runJob.certificateRequestService.attachCertificateToRequest).toHaveBeenCalledWith(
      expect.objectContaining({ certificateId: "issued-1" })
    );
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
  });
});

describe("certificate issuance queue, an ACME CA that is busy or unreachable", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.useRealTimers());

  const setup = () => {
    const runJob = buildQueue();
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "acme-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: CaType.ACME }
    });
    const run = (data: Partial<TIssueCertificateFromProfileJobData> = {}) =>
      runJob(
        {
          caType: CaType.ACME,
          isRenewal: false,
          originalCertificateId: undefined,
          keyAlgorithm: "EC_prime256v1",
          ...data
        },
        "lock-token"
      );
    return { runJob, run, order: acmeFns.orderCertificate };
  };

  test("reschedules the job after the CA's Retry-After instead of failing the request, and keeps the first wait start", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runJob, run, order } = setup();
    order.mockRejectedValue(new AcmeTransientError("Service busy; retry later.", 30_000));

    await expect(run()).rejects.toBeInstanceOf(DelayedError);

    expect(runJob.moveToDelayed).toHaveBeenCalledWith(Date.now() + 30_000, "lock-token");
    expect(runJob.updateData).toHaveBeenCalledWith(
      expect.objectContaining({ acmeWaitStartedAt: new Date().toISOString() })
    );
    expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      "Waiting to retry the ACME certificate authority: Service busy; retry later."
    );
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();

    vi.clearAllMocks();
    const firstWaitStartedAt = new Date(Date.now() - 60_000).toISOString();
    await expect(run({ acmeWaitStartedAt: firstWaitStartedAt })).rejects.toBeInstanceOf(DelayedError);
    expect(runJob.updateData).not.toHaveBeenCalled();
  });

  test("fails the request with the CA's last answer when its Retry-After falls past the ACME limit", async () => {
    const { runJob, run, order } = setup();
    order.mockRejectedValue(new AcmeTransientError("too many new orders recently", 3 * 60 * 60 * 1000));

    await expect(run()).rejects.toThrow(
      "past the 5 minute limit for an order. Last error: too many new orders recently"
    );

    expect(runJob.moveToDelayed).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: CertificateRequestStatus.FAILED })
    );
  });

  test("waits at least the recheck interval when the CA answers Retry-After: 0", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runJob, run, order } = setup();
    order.mockRejectedValue(new AcmeTransientError("Service busy; retry later.", 0));

    await expect(run()).rejects.toBeInstanceOf(DelayedError);

    expect(runJob.moveToDelayed).toHaveBeenCalledWith(Date.now() + 10_000, "lock-token");
  });

  test.each([
    { when: "asks to retry hours later", retryAfterMs: 3 * 60 * 60 * 1000, expected: ". Retry after " },
    { when: "gives no Retry-After", retryAfterMs: undefined, expected: "too many certificates already issued" }
  ])(
    "keeps a rate limit terminal with the rate-limit message when the CA $when",
    async ({ retryAfterMs, expected }) => {
      const { runJob, run, order } = setup();
      order.mockRejectedValue(new AcmeTransientError("too many certificates already issued", retryAfterMs, true));

      await expect(run()).rejects.toBeInstanceOf(UnrecoverableError);

      expect(runJob.moveToDelayed).not.toHaveBeenCalled();
      expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          status: CertificateRequestStatus.FAILED,
          errorMessage: expect.stringContaining(
            "ACME CA rate-limited the order: too many certificates already issued"
          ) as string
        })
      );
      expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: expect.stringContaining(expected) as string })
      );
    }
  );

  test("stops retrying an order that failed after finalize even when the failed status can't be saved", async () => {
    const { runJob, run, order } = setup();
    order.mockRejectedValue(new AcmeOrderFinalizedError("the certificate may already be issued"));
    runJob.certificateRequestService.updateCertificateRequestStatus.mockRejectedValue(
      new Error("database unavailable")
    );

    await expect(run()).rejects.toBeInstanceOf(UnrecoverableError);

    expect(runJob.moveToDelayed).not.toHaveBeenCalled();
  });
});

describe("certificate issuance queue, a temporary CA error", () => {
  beforeEach(() => vi.clearAllMocks());

  const setup = (caType: CaType) => {
    const runJob = buildQueue();
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "external-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: caType }
    });
    const order = orderFns[caType as keyof typeof orderFns].orderCertificate;
    const run = (attemptsMade: number) =>
      runJob({ caType, isRenewal: false, originalCertificateId: undefined }, "lock-token", {
        attemptsMade,
        attempts: 3
      });
    return { runJob, order, run };
  };

  test("keeps the request pending and rethrows while attempts remain", async () => {
    const { runJob, order, run } = setup(CaType.VENAFI_TPP);
    order.mockRejectedValue(new RetryableCaError("Venafi TPP is unreachable"));

    await expect(run(0)).rejects.toBeInstanceOf(RetryableCaError);

    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
    expect(runJob.certificateRequestDAL.setPendingMessage).toHaveBeenCalledWith(
      CERTIFICATE_REQUEST_ID,
      "Retrying shortly: Venafi TPP is unreachable"
    );
  });

  test("stops retrying an order the CA may have accepted even when the failed status can't be saved", async () => {
    const { runJob, order, run } = setup(CaType.VENAFI_TPP);
    order.mockRejectedValue(new CaOrderOutcomeUnknownError("A certificate may exist in Venafi TPP"));
    runJob.certificateRequestService.updateCertificateRequestStatus.mockRejectedValue(
      new Error("database unavailable")
    );

    await expect(run(0)).rejects.toBeInstanceOf(UnrecoverableError);
  });

  test("fails the request with the message on the last attempt", async () => {
    const { runJob, order, run } = setup(CaType.VENAFI_TPP);
    order.mockRejectedValue(new RetryableCaError("Venafi TPP is unreachable"));

    await expect(run(2)).rejects.toBeInstanceOf(RetryableCaError);

    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage:
          "Certificate issuance failed: Venafi TPP is unreachable. Request the certificate again in a few minutes."
      })
    );
  });

  test("still fails a non-retryable error on the first attempt", async () => {
    const { runJob, order, run } = setup(CaType.VENAFI_TPP);
    order.mockRejectedValue(new BadRequestError({ message: "Venafi TPP rejected the request" }));

    await expect(run(0)).rejects.toThrow("Venafi TPP rejected the request");

    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({ status: CertificateRequestStatus.FAILED })
    );
  });
});

describe("certificate issuance queue, a renewal retried after its original was deleted", () => {
  beforeEach(() => vi.clearAllMocks());

  const setup = (caType: CaType, requestRow: Record<string, unknown> = {}, extraDeps: Record<string, unknown> = {}) => {
    const runJob = buildQueue(extraDeps);
    runJob.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue({
      id: CA_ID,
      name: "external-ca",
      status: CaStatus.ACTIVE,
      projectId: "project-1",
      externalCa: { id: "external-ca-1", type: caType }
    });
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING,
      ...requestRow
    });
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID, deletedAt: new Date() });
    const order = orderFns[caType as keyof typeof orderFns].orderCertificate;
    const run = () => runJob({ caType }, "lock-token", { attemptsMade: 1, attempts: 3 });
    return { runJob, order, run };
  };

  const resumeRow = (key: string, savedOrder: object) => ({
    metadata: JSON.stringify({ [key]: { ...savedOrder, waitStartedAt: new Date().toISOString() } }),
    encryptedPrivateKey: Buffer.from("enc:PEM")
  });

  test.each([
    { name: "AWS Private CA with nothing submitted", caType: CaType.AWS_PCA, row: {} },
    {
      name: "Azure AD CS with a saved key but no request id",
      caType: CaType.AZURE_AD_CS,
      row: resumeRow("azureAdCs", {})
    }
  ])("fails without calling the CA: $name", async ({ caType, row }) => {
    const { runJob, order, run } = setup(caType, row);

    await expect(run()).rejects.toThrow();

    expect(order).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        failureStage: CaOperationFailureStage.Infisical
      })
    );
  });

  const REQUESTED_AT = new Date("2026-12-01T10:00:00Z");
  const changedOriginal = (runJob: ReturnType<typeof buildQueue>, original: object, successorCreatedAt?: Date) => {
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING,
      createdAt: REQUESTED_AT
    });
    runJob.certificateDAL.findById.mockImplementation(async (id: string) =>
      id === ORIGINAL_CERTIFICATE_ID
        ? { id: ORIGINAL_CERTIFICATE_ID, commonName: "example.com", ...original }
        : { id, createdAt: successorCreatedAt }
    );
  };

  test.each([
    {
      when: "renewed by another request after it was requested",
      original: { renewedByCertificateId: "successor-1" },
      successor: new Date("2026-12-01T10:00:05Z"),
      message: "renewed by another request after this renewal was requested"
    },
    {
      when: "revoked, even with a revocation time older than the request",
      original: { revokedAt: new Date("2026-11-30T10:00:00Z") },
      successor: undefined,
      message: "was revoked, so it wasn't renewed"
    }
  ])("stops a renewal whose original was $when, before any order", async ({ original, successor, message }) => {
    const { runJob, order, run } = setup(CaType.AWS_PCA);
    changedOriginal(runJob, original, successor);

    await expect(run()).rejects.toThrow(message);

    expect(order).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        failureStage: CaOperationFailureStage.Infisical
      })
    );
  });

  test("still renews an original that already had a successor when it was requested, as EST and SCEP re-enrollment do", async () => {
    const { runJob, order, run } = setup(CaType.AWS_PCA);
    changedOriginal(runJob, { renewedByCertificateId: "successor-1" }, new Date("2026-11-01T00:00:00Z"));
    order.mockRejectedValue(new RetryableCaError("AWS Private CA is unavailable"));

    await expect(run()).rejects.toBeInstanceOf(RetryableCaError);

    expect(order).toHaveBeenCalled();
  });

  test("still renews for a SCEP client whose original got a successor after the request, linking at the end of the chain", async () => {
    const { runJob, order, run } = setup(CaType.AWS_PCA);
    changedOriginal(runJob, { renewedByCertificateId: "successor-1" }, new Date("2026-12-01T10:00:05Z"));
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING,
      createdAt: REQUESTED_AT,
      enrollmentType: EnrollmentType.SCEP
    });
    order.mockRejectedValue(new RetryableCaError("AWS Private CA is unavailable"));

    await expect(run()).rejects.toBeInstanceOf(RetryableCaError);

    expect(order).toHaveBeenCalled();
  });

  test("checks the original on an AWS ACM retry when ACM never accepted the order", async () => {
    const { runJob, order, run } = setup(CaType.AWS_ACM_PUBLIC_CA);

    await expect(run()).rejects.toThrow("was deleted");

    expect(order).not.toHaveBeenCalled();
    expect(runJob.updateData).not.toHaveBeenCalled();
  });

  test("saves that AWS ACM accepted the renewal as soon as ACM reports it, before later reads can fail", async () => {
    const { runJob, order } = setup(CaType.AWS_ACM_PUBLIC_CA);
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID });
    order.mockImplementation(async ({ onRenewalAccepted }: { onRenewalAccepted: () => Promise<void> }) => {
      await onRenewalAccepted();
      throw new RetryableCaError("AWS Certificate Manager failed with a temporary error");
    });

    await expect(
      runJob({ caType: CaType.AWS_ACM_PUBLIC_CA }, "lock-token", { attemptsMade: 0, attempts: 30 })
    ).rejects.toBeInstanceOf(RetryableCaError);

    expect(runJob.updateData).toHaveBeenCalledWith(expect.objectContaining({ acmOrderAccepted: true }));
  });

  test("remembers that AWS ACM accepted the order, so later polls skip the start-of-run check", async () => {
    const { runJob, order } = setup(CaType.AWS_ACM_PUBLIC_CA);
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID });
    order.mockRejectedValue(new AcmPendingError("AWS ACM renewal has not completed yet"));

    await expect(
      runJob({ caType: CaType.AWS_ACM_PUBLIC_CA }, "lock-token", { attemptsMade: 0, attempts: 30 })
    ).rejects.toBeInstanceOf(AcmPendingError);

    expect(runJob.updateData).toHaveBeenCalledWith(expect.objectContaining({ acmOrderAccepted: true }));
  });

  type TCanWrite = (params: { submitsRenewal: boolean }) => Promise<boolean>;

  test("checks again before AWS ACM would be asked to renew, and fails without writing", async () => {
    const { runJob, order, run } = setup(CaType.AWS_ACM_PUBLIC_CA);
    const wrote = vi.fn();
    order.mockImplementation(async ({ canWriteForRenewal }: { canWriteForRenewal: TCanWrite }) => {
      if (await canWriteForRenewal({ submitsRenewal: true })) wrote();
    });

    await expect(run()).rejects.toThrow();

    expect(wrote).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        failureStage: CaOperationFailureStage.Infisical
      })
    );
  });

  test("stops before AWS ACM would be asked to renew when the request stopped being pending during the validation writes", async () => {
    const { runJob, order, run } = setup(CaType.AWS_ACM_PUBLIC_CA);
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID });
    const wrote = vi.fn();
    order.mockImplementation(async ({ canWriteForRenewal }: { canWriteForRenewal: TCanWrite }) => {
      runJob.certificateRequestDAL.findById.mockResolvedValue({
        id: CERTIFICATE_REQUEST_ID,
        status: CertificateRequestStatus.FAILED
      });
      if (await canWriteForRenewal({ submitsRenewal: true })) wrote();
    });

    await expect(run()).rejects.toBeInstanceOf(UnrecoverableError);

    expect(wrote).not.toHaveBeenCalled();
  });

  test("lets a renewal AWS ACM already has keep polling, without writes, after the original was deleted", async () => {
    const { runJob, order } = setup(CaType.AWS_ACM_PUBLIC_CA);
    let mayWrite: boolean | undefined;
    let pollOnly: boolean | undefined;
    order.mockImplementation(
      async ({ canWriteForRenewal, renewalAccepted }: { canWriteForRenewal: TCanWrite; renewalAccepted: boolean }) => {
        pollOnly = renewalAccepted;
        mayWrite = await canWriteForRenewal({ submitsRenewal: false });
        throw new AcmPendingError("AWS ACM renewal has not completed yet");
      }
    );

    await expect(
      runJob({ caType: CaType.AWS_ACM_PUBLIC_CA, acmOrderAccepted: true }, "lock-token", {
        attemptsMade: 1,
        attempts: 30
      })
    ).rejects.toBeInstanceOf(AcmPendingError);

    expect(mayWrite).toBe(false);
    expect(pollOnly, "ACM is told never to send RenewCertificate again").toBe(true);
  });

  test("checks the original again right before Google Cloud CA Service would be asked to issue, and fails without saving", async () => {
    const { runJob, order, run } = setup(CaType.GCP_CAS);
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID });
    const created = vi.fn();
    order.mockImplementation(async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
      runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID, deletedAt: new Date() });
      await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
      created();
    });

    await expect(run()).rejects.toThrow("was deleted");

    expect(created).not.toHaveBeenCalled();
    expect(runJob.certificateRequestDAL.saveExternalCaResumeState).not.toHaveBeenCalled();
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        failureStage: CaOperationFailureStage.Infisical
      })
    );
  });

  test("saves the certificate Google Cloud CA Service issued even after the original was deleted meanwhile", async () => {
    const { runJob, order, run } = setup(CaType.GCP_CAS);
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID });
    order.mockImplementation(async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
      await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
      runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID, deletedAt: new Date() });
      await onSubmitted({ sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME });
      throw new RetryableCaError("Google Cloud CA Service is unavailable");
    });

    await expect(run()).rejects.toBeInstanceOf(RetryableCaError);

    const saves = runJob.certificateRequestDAL.saveExternalCaResumeState.mock.calls as unknown as [
      string,
      { metadataPatch: Record<string, object> }
    ][];
    expect(saves.at(-1)![1].metadataPatch.gcpCas).toMatchObject({ certificateName: GCP_CERTIFICATE_NAME });
  });

  test("keeps reading back a certificate Google Cloud CA Service already issued after the original was deleted", async () => {
    const { order, run } = setup(
      CaType.GCP_CAS,
      resumeRow("gcpCas", { sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME })
    );
    order.mockRejectedValue(new RetryableCaError("Google Cloud CA Service is unavailable"));

    await expect(run()).rejects.toBeInstanceOf(RetryableCaError);

    expect(order).toHaveBeenCalledWith(
      expect.objectContaining({
        resume: { sentToPool: GCP_POOL, certificateName: GCP_CERTIFICATE_NAME, privateKey: "PEM" }
      })
    );
  });

  test("tells Google Cloud CA Service that an earlier run sent a create it never recorded an answer for", async () => {
    const { runJob, order, run } = setup(CaType.GCP_CAS, resumeRow("gcpCas", { sentToPool: GCP_POOL }));
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID });
    order.mockRejectedValue(new RetryableCaError("Google Cloud CA Service is unavailable"));

    await expect(run()).rejects.toBeInstanceOf(RetryableCaError);

    expect(order).toHaveBeenCalledWith(
      expect.objectContaining({ resume: { sentToPool: GCP_POOL, privateKey: "PEM" } })
    );
  });

  test("saves the mark that a Google Cloud CA Service create is about to be sent, and drops it on the next save", async () => {
    const { runJob, order, run } = setup(CaType.GCP_CAS);
    runJob.certificateDAL.findById.mockResolvedValue({ id: ORIGINAL_CERTIFICATE_ID });
    order.mockImplementation(async ({ onSubmitted }: { onSubmitted: TSubmit }) => {
      await onSubmitted({ privateKey: "PEM", sentToPool: GCP_POOL });
      await onSubmitted({});
      throw new RetryableCaError("Google Cloud CA Service is unavailable");
    });

    await expect(run()).rejects.toBeInstanceOf(RetryableCaError);

    const saves = runJob.certificateRequestDAL.saveExternalCaResumeState.mock.calls as unknown as [
      string,
      { metadataPatch: Record<string, { sentToPool?: string }> }
    ][];
    expect(saves.map(([, { metadataPatch }]) => metadataPatch.gcpCas.sentToPool)).toEqual([GCP_POOL, undefined]);
  });

  const renewedSinceRequest = (runJob: ReturnType<typeof buildQueue>, savedOrder: object) => {
    changedOriginal(runJob, { renewedByCertificateId: "successor-1" }, new Date("2026-12-01T10:00:05Z"));
    runJob.certificateRequestDAL.findById.mockResolvedValue({
      id: CERTIFICATE_REQUEST_ID,
      status: CertificateRequestStatus.PENDING,
      createdAt: REQUESTED_AT,
      ...resumeRow("gcpCas", savedOrder)
    });
  };

  test("finishes a Google Cloud CA Service renewal whose create an earlier run sent, though another request renewed the original since", async () => {
    const { runJob, order, run } = setup(CaType.GCP_CAS, {}, attachableDeps());
    renewedSinceRequest(runJob, { sentToPool: GCP_POOL });
    order.mockImplementation(issuesFromGcpCas);

    await run();

    expect(runJob.certificateRequestService.attachCertificateToRequest).toHaveBeenCalledWith(
      expect.objectContaining({ certificateId: "issued-1" })
    );
    expect(runJob.certificateRequestService.updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test("fails a DevOps Google Cloud CA Service renewal an earlier run sent with the warning that it may have issued, not the renewal check", async () => {
    const { runJob, order, run } = setup(CaType.GCP_CAS);
    renewedSinceRequest(runJob, { sentToPool: GCP_POOL });
    const mayHaveIssued =
      "An earlier attempt sent the certificate request to Google Cloud CA Service for CA pool 'pool' and didn't finish. It may have issued the certificate.";
    order.mockRejectedValue(new CaOrderOutcomeUnknownError(mayHaveIssued));

    await expect(run()).rejects.toThrow(mayHaveIssued);

    expect(runJob.certificateRequestService.updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage: `Certificate issuance failed: ${mayHaveIssued}`
      })
    );
  });

  test("keeps checking an order the CA already accepted", async () => {
    const { order, run } = setup(CaType.AWS_PCA, resumeRow("awsPca", { certificateArn: ARN }));
    order.mockRejectedValue(new RetryableCaError("AWS Private CA is unavailable"));

    await expect(run()).rejects.toBeInstanceOf(RetryableCaError);

    expect(order).toHaveBeenCalled();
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

  it("fails a SAN stored before names were written in punycode as an Infisical failure, before calling the CA", async () => {
    const runJob = buildQueue();

    await runJob({
      ...newOrder,
      ttl: "90d",
      altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "bücher.example" }]
    }).catch(() => undefined);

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
