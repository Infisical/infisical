import * as x509 from "@peculiar/x509";
import { AxiosError, AxiosHeaders } from "axios";

import { TCertificateRequests } from "@app/db/schemas";
import {
  AppConnectionProvider,
  assertZeroSslSuccessPayload,
  toZeroSslApiError,
  ZEROSSL_ERROR_CODES,
  ZeroSslApiError
} from "@app/domains/platform/app-connections/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName } from "@app/queue";
import {
  CertificateRequestStatus,
  CertSubjectAlternativeNameType
} from "@app/services/certificate-common/certificate-constants";
import { getExternalMetadataRenewalTtl } from "@app/services/certificate-common/external-metadata-schemas";
import { CertKeyAlgorithm, CrlReason } from "@app/services/certificate/certificate-types";

import { AcmeDnsProvider } from "../acme/acme-certificate-authority-enums";
import { CaStatus, CaType } from "../certificate-authority-enums";
import {
  ZEROSSL_DCV_CLEANUP_MAX_ATTEMPTS,
  ZEROSSL_DCV_CLEANUP_RETRY_DELAY_MS,
  ZEROSSL_MAX_PENDING_MESSAGE_LENGTH,
  ZEROSSL_VALIDITY_DAYS_200,
  ZEROSSL_VALIDITY_DAYS_90,
  ZeroSslCancelOutcome,
  ZeroSslCertificateStatus,
  ZeroSslProcessorOutcome,
  ZeroSslRevocationReason
} from "./zerossl-certificate-authority-enums";
import { buildZeroSslPendingMessage, ZeroSslCertificateAuthorityFns } from "./zerossl-certificate-authority-fns";
import {
  processZeroSslPendingValidationRequest,
  TProcessZeroSslRequestDeps
} from "./zerossl-certificate-authority-processor";
import {
  collectZeroSslSubjects,
  parseZeroSslValidityDays,
  validateZeroSslIssuanceInputs
} from "./zerossl-certificate-authority-validators";
import { matchZeroSslDcvRecords, zeroSslDomainValidationFactory } from "./zerossl-domain-validation";

// executionPromise marks it a Knex transaction, which sealKnexTransaction requires.
const KNEX_TX = { executionPromise: Promise.resolve() };

const {
  client,
  recordApprovedRenewalIssuedMock,
  reportCertificateIssuedMock,
  dnsGetZoneMock,
  dnsUpsertCnameMock,
  dnsDeleteCnameMock
} = vi.hoisted(() => ({
  client: {
    createCertificate: vi.fn(),
    getCertificate: vi.fn(),
    downloadCertificate: vi.fn(),
    cancelCertificate: vi.fn(),
    revokeCertificate: vi.fn(),
    verifyDomains: vi.fn()
  },
  recordApprovedRenewalIssuedMock: vi.fn(),
  reportCertificateIssuedMock: vi.fn(),
  dnsGetZoneMock: vi.fn(),
  dnsUpsertCnameMock: vi.fn(),
  dnsDeleteCnameMock: vi.fn()
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
const { applyAsyncIssuedCertificateSettingsMock } = vi.hoisted(() => ({
  applyAsyncIssuedCertificateSettingsMock: vi.fn(async (_deps: unknown, args: { applicationId?: string | null }) =>
    args.applicationId === undefined ? null : args.applicationId
  )
}));
vi.mock("../async-issued-certificate-fns", () => ({
  applyAsyncIssuedCertificateSettings: applyAsyncIssuedCertificateSettingsMock
}));
vi.mock("@app/lib/delay", () => ({
  delay: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("./zerossl-api-client", () => ({
  createZeroSslApiClient: () => client
}));
vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  decryptAppConnectionCredentials: vi.fn().mockResolvedValue({ apiKey: "test-api-key" }),
  decryptAppConnection: vi.fn().mockResolvedValue({ id: "dns-conn-1", credentials: { apiToken: "tok" } })
}));
vi.mock("../dns-providers/dns-txt-records", () => ({
  DNS_TXT_RECORD_PROVIDERS: {
    route53: { getZone: dnsGetZoneMock },
    cloudflare: { getZone: dnsGetZoneMock }
  }
}));
vi.mock("../dns-providers/dns-cname-records", () => ({
  DNS_CNAME_RECORD_PROVIDERS: {
    route53: { upsertCnameRecord: dnsUpsertCnameMock, deleteCnameRecord: dnsDeleteCnameMock },
    cloudflare: { upsertCnameRecord: dnsUpsertCnameMock, deleteCnameRecord: dnsDeleteCnameMock }
  }
}));
vi.mock("@app/services/certificate-request/certificate-request-fns", () => ({
  recordApprovedRenewalIssued: recordApprovedRenewalIssuedMock
}));
vi.mock("@app/services/certificate-common/certificate-telemetry-fns", () => ({
  reportCertificateIssued: reportCertificateIssuedMock
}));

const CA_ID = "11111111-1111-4111-8111-111111111111";
const CONN_ID = "22222222-2222-4222-8222-222222222222";
const DNS_CONN_ID = "66666666-6666-4666-8666-666666666666";
const DNS_CONN_ID_2 = "77777777-7777-4777-8777-777777777777";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const SERIAL_NUMBER = "0a1b2c";
const ZEROSSL_CERT_ID = "a856a39a1c3ad0s8asa606g37667d221";

describe("ZeroSSL validators", () => {
  test("accepts exact 90d and 200d TTLs and rejects all other values", () => {
    expect(parseZeroSslValidityDays("90d")).toBe(ZEROSSL_VALIDITY_DAYS_90);
    expect(parseZeroSslValidityDays("200d")).toBe(ZEROSSL_VALIDITY_DAYS_200);
    expect(parseZeroSslValidityDays(" 90d ")).toBe(ZEROSSL_VALIDITY_DAYS_90);

    for (const invalidTtl of ["30d", "89d", "91d", "199d", "365d", "1y", "2160h", "4800h", "invalid"]) {
      expect(() => parseZeroSslValidityDays(invalidTtl)).toThrow(BadRequestError);
    }
  });

  test("allows single wildcard repeated in CN and SAN, rejects wildcard combined with extra domain", () => {
    const singleWildcard = collectZeroSslSubjects({
      commonName: "*.example.com",
      altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "*.EXAMPLE.COM" }]
    });
    expect(singleWildcard.commonName).toBe("*.example.com");
    expect(singleWildcard.subjects).toHaveLength(1);

    expect(() =>
      collectZeroSslSubjects({
        commonName: "*.example.com",
        altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "example.com" }]
      })
    ).toThrow(/wildcard domains/i);
  });

  test("refuses an IP address submitted as a DNS name SAN instead of re-typing it", () => {
    expect(() =>
      collectZeroSslSubjects({
        commonName: "example.com",
        altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "203.0.113.10" }]
      })
    ).toThrow(/IP address SAN/);
    expect(() =>
      collectZeroSslSubjects({
        commonName: "example.com",
        altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "2001:db8::1" }]
      })
    ).toThrow(/IP address SAN/);
  });

  test("allows DNS and IPv4 SANs and rejects IPv6, email, URI, and unsupported key algorithms", () => {
    expect(() =>
      validateZeroSslIssuanceInputs({
        keyAlgorithm: CertKeyAlgorithm.RSA_2048,
        commonName: "example.com",
        altNames: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "203.0.113.10" }],
        ttl: "90d"
      })
    ).not.toThrow();

    expect(() =>
      validateZeroSslIssuanceInputs({
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        commonName: "example.com",
        ttl: "200d"
      })
    ).not.toThrow();

    expect(() =>
      validateZeroSslIssuanceInputs({
        keyAlgorithm: CertKeyAlgorithm.RSA_3072,
        commonName: "example.com",
        ttl: "90d"
      })
    ).toThrow(BadRequestError);

    expect(() =>
      validateZeroSslIssuanceInputs({
        keyAlgorithm: CertKeyAlgorithm.RSA_2048,
        commonName: "example.com",
        altNames: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "2001:db8::1" }],
        ttl: "90d"
      })
    ).toThrow(/IPv4/i);

    expect(() =>
      validateZeroSslIssuanceInputs({
        keyAlgorithm: CertKeyAlgorithm.RSA_2048,
        commonName: "example.com",
        altNames: [{ type: CertSubjectAlternativeNameType.EMAIL, value: "john.smith@example.com" }],
        ttl: "90d"
      })
    ).toThrow(/DNS name and IPv4/i);
  });

  test("rejects commas, whitespace, and invalid DNS characters in CN and DNS SANs", () => {
    for (const invalidDomain of [
      "evil.net,a.example.com",
      "a.example.com b.example.com",
      "bad_label.example.com",
      "-leading.example.com",
      "example..com",
      "*.*.example.com",
      "*.com",
      "localhost"
    ]) {
      expect(() => collectZeroSslSubjects({ commonName: invalidDomain })).toThrow(BadRequestError);
      expect(() =>
        collectZeroSslSubjects({
          commonName: "valid.example.com",
          altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: invalidDomain }]
        })
      ).toThrow(BadRequestError);
    }
  });

  test("rejects missing, empty, or whitespace TTL in validateZeroSslIssuanceInputs", () => {
    for (const missingTtl of [undefined, null, "", "   "]) {
      expect(() =>
        validateZeroSslIssuanceInputs({
          keyAlgorithm: CertKeyAlgorithm.RSA_2048,
          commonName: "example.com",
          ttl: missingTtl
        })
      ).toThrow(BadRequestError);
    }
  });
});

describe("ZeroSSL error handling and pending message", () => {
  test("parses HTTP 200 error payloads and strips AxiosError secret headers", () => {
    expect(() =>
      assertZeroSslSuccessPayload(
        { success: false, error: { code: ZEROSSL_ERROR_CODES.INVALID_ACCESS_KEY, type: "invalid_access_key" } },
        "connection validation",
        200
      )
    ).toThrow(ZeroSslApiError);

    const secretKey = "super-secret-zerossl-key-value";
    const axiosErr = new AxiosError(
      "Request failed with status code 500",
      "ERR_BAD_RESPONSE",
      { headers: new AxiosHeaders({ Authorization: `ApiKey ${secretKey}` }) },
      undefined,
      {
        status: 500,
        statusText: "Internal Server Error",
        headers: {},
        config: { headers: new AxiosHeaders({ Authorization: `ApiKey ${secretKey}` }) },
        data: { success: false, error: { code: 111, type: "internal_server_error" } }
      }
    );

    const apiError = toZeroSslApiError(axiosErr, "certificate lookup");
    expect(apiError).toBeInstanceOf(ZeroSslApiError);
    expect(apiError.code).toBe(111);
    expect(apiError.cause).toBeUndefined();
    expect(JSON.stringify(apiError)).not.toContain(secretKey);
    expect(apiError.message).not.toContain(secretKey);
  });

  test("gives HTTP file upload steps for every name when the order includes an IP address", () => {
    const content = ["0123abcd", "comodoca.com", "unique-value"];
    const message = buildZeroSslPendingMessage({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft,
      validation: {
        other_methods: {
          "app.example.com": {
            cname_validation_p1: "_abc.app.example.com",
            cname_validation_p2: "def.sectigo.com",
            file_validation_url_http: "http://app.example.com/.well-known/pki-validation/ABC.txt",
            file_validation_content: content
          },
          "203.0.113.10": {
            file_validation_url_http: "http://203.0.113.10/.well-known/pki-validation/ABC.txt",
            file_validation_content: content
          }
        }
      }
    });

    expect(message).toBe(
      `This order includes an IP address, so ZeroSSL validates every name by HTTP file upload. Serve a file containing these 3 lines: "0123abcd", "comodoca.com", "unique-value", at each of these URLs: http://app.example.com/.well-known/pki-validation/ABC.txt, http://203.0.113.10/.well-known/pki-validation/ABC.txt. Then verify certificate ${ZEROSSL_CERT_ID} in ZeroSSL with HTTP file upload.`
    );
    expect(message).not.toContain("CNAME");
  });

  test("builds bounded CNAME and HTTP validation hints", () => {
    const cnameMsg = buildZeroSslPendingMessage({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft,
      validation: {
        other_methods: {
          "example.com": {
            cname_validation_p1: "_abc.example.com",
            cname_validation_p2: "def.sectigo.com"
          }
        }
      }
    });
    expect(cnameMsg).toContain("_abc.example.com -> def.sectigo.com");

    const ipv4Msg = buildZeroSslPendingMessage({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft,
      validation: {
        other_methods: {
          "203.0.113.10": {
            file_validation_url_http: "http://203.0.113.10/.well-known/pki-validation/ABC.txt"
          }
        }
      }
    });
    expect(ipv4Msg).toContain("http://203.0.113.10/.well-known/pki-validation/ABC.txt");

    const longMsg = buildZeroSslPendingMessage({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft,
      validation: {
        other_methods: {
          "example.com": {
            cname_validation_p1: "a".repeat(700),
            cname_validation_p2: "b".repeat(700)
          }
        }
      }
    });
    expect(longMsg.length).toBeLessThanOrEqual(ZEROSSL_MAX_PENDING_MESSAGE_LENGTH);
  });
  test("getExternalMetadataRenewalTtl reuses stored validityDays for ZeroSSL only", () => {
    expect(
      getExternalMetadataRenewalTtl({
        type: CaType.ZEROSSL,
        certificateId: ZEROSSL_CERT_ID,
        validityDays: ZEROSSL_VALIDITY_DAYS_200
      })
    ).toBe("200d");
    expect(getExternalMetadataRenewalTtl({ type: CaType.GODADDY, certificateId: "gd-1" })).toBeUndefined();
    expect(getExternalMetadataRenewalTtl(null)).toBeUndefined();
  });
});

describe("ZeroSSL CA order, attach, cancel, and revoke", () => {
  const buildFns = () => {
    const validateAppConnectionUsageById = vi
      .fn()
      .mockImplementation(async (_app: unknown, { connectionId }: { connectionId: string }) => ({
        id: connectionId,
        app: connectionId === CONN_ID ? AppConnectionProvider.ZeroSSL : AppConnectionProvider.Cloudflare,
        credentials: { apiToken: "tok" }
      }));
    const certificateDALCreate = vi.fn();
    let storedExternalConfig: Record<string, unknown> = {};
    const externalCaCreate = vi
      .fn()
      .mockImplementation(async (payload: { configuration?: Record<string, unknown> }) => {
        storedExternalConfig = payload.configuration ?? {};
        return { id: "ext-1" };
      });
    const externalCaUpdate = vi
      .fn()
      .mockImplementation(async (_filter: unknown, payload: { configuration?: Record<string, unknown> }) => {
        if (payload.configuration !== undefined) {
          storedExternalConfig = payload.configuration;
        }
        return {};
      });
    const findExistingIdsForKeyShare = vi.fn().mockResolvedValue([DNS_CONN_ID]);
    const appConnectionFindById = vi.fn().mockImplementation(async (id: string) => ({
      id,
      app: id === CONN_ID ? AppConnectionProvider.ZeroSSL : AppConnectionProvider.Cloudflare,
      orgId: "org-1",
      projectId: null,
      encryptedCredentials: Buffer.from("")
    }));
    const caCreate = vi.fn().mockResolvedValue({
      id: CA_ID,
      name: "zerossl-dv",
      projectId: PROJECT_ID,
      enableDirectIssuance: false,
      hasDeleteProtection: false,
      status: CaStatus.ACTIVE
    });
    const caUpdateById = vi.fn().mockResolvedValue({
      id: CA_ID,
      name: "zerossl-dv",
      projectId: PROJECT_ID,
      enableDirectIssuance: false,
      hasDeleteProtection: false,
      status: CaStatus.ACTIVE
    });
    const caFindByIdWithAssociatedCa = vi.fn().mockImplementation(async () => ({
      id: CA_ID,
      name: "zerossl-dv",
      projectId: PROJECT_ID,
      enableDirectIssuance: false,
      hasDeleteProtection: false,
      status: CaStatus.ACTIVE,
      externalCa: {
        id: "ext-1",
        type: CaType.ZEROSSL,
        appConnectionId: CONN_ID,
        configuration: storedExternalConfig
      }
    }));

    const fns = ZeroSslCertificateAuthorityFns({
      connectionAccessService: {
        findById: appConnectionFindById,
        within: () => ({ lockExistingForKeyShare: findExistingIdsForKeyShare }),
        connectForProject: validateAppConnectionUsageById
      },
      certificateAuthorityDAL: {
        create: caCreate,
        updateById: caUpdateById,
        findById: vi.fn().mockResolvedValue({ id: CA_ID, projectId: PROJECT_ID }),
        findWithAssociatedCa: vi.fn().mockResolvedValue([]),
        transaction: vi.fn((cb: (tx: unknown) => Promise<unknown>) => cb(KNEX_TX)),
        findByIdWithAssociatedCa: caFindByIdWithAssociatedCa
      },
      externalCertificateAuthorityDAL: {
        create: externalCaCreate,
        update: externalCaUpdate,
        findExternalCaConfigurationForUpdate: vi.fn().mockImplementation(async () => ({
          appConnectionId: CONN_ID,
          dnsZones: storedExternalConfig.dnsZones
        }))
      },
      certificateDAL: {
        create: certificateDALCreate,
        findById: vi.fn(),
        findOne: vi.fn(),
        updateById: vi.fn(),
        transaction: vi.fn((cb: (tx: unknown) => Promise<unknown>) => cb(KNEX_TX)),
        findOneLiveFirst: vi.fn().mockResolvedValue({
          id: "cert-1",
          serialNumber: SERIAL_NUMBER,
          externalMetadata: {
            type: CaType.ZEROSSL,
            certificateId: ZEROSSL_CERT_ID,
            validityDays: ZEROSSL_VALIDITY_DAYS_90
          }
        })
      },
      certificateBodyDAL: { create: vi.fn() },
      certificateSecretDAL: { create: vi.fn() },
      kmsDataKeyService: {
        getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1")
      },
      kmsKeyService: {
        encryptWithKmsKey: vi.fn().mockResolvedValue(async () => ({ cipherTextBlob: Buffer.from("enc") }))
      },
      instanceConfigService: {},
      oidcIssuerService: {},
      gatewayConnectionService: {},
      gatewayRoutingService: {},
      keyStore: { acquireLock: vi.fn().mockResolvedValue({ release: vi.fn().mockResolvedValue(undefined) }) },
      queueService: { queue: vi.fn() }
    } as unknown as Parameters<typeof ZeroSslCertificateAuthorityFns>[0]);

    return {
      fns,
      connectForProject: validateAppConnectionUsageById,
      certificateDALCreate,
      externalCaCreate,
      externalCaUpdate,
      findExistingIdsForKeyShare,
      appConnectionFindById,
      caFindByIdWithAssociatedCa
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("orderCertificate encrypts generated key before submit and sends strict_domains + exact validity", async () => {
    const { fns } = buildFns();
    client.createCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft,
      validation: {
        other_methods: {
          "web.example.com": {
            cname_validation_p1: "_abc.web.example.com",
            cname_validation_p2: "abc.comodoca.com"
          }
        }
      }
    });

    const result = await fns.orderCertificate({
      caId: CA_ID,
      commonName: "web.example.com",
      altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" }],
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
      ttl: "90d"
    });

    expect(client.createCertificate).toHaveBeenCalledWith(
      expect.objectContaining({
        certificate_domains: "web.example.com,api.example.com",
        certificate_validity_days: ZEROSSL_VALIDITY_DAYS_90,
        strict_domains: 1
      })
    );
    expect(result.encryptedPrivateKey).toBeInstanceOf(Buffer);
    expect(result.certificateId).toBe(ZEROSSL_CERT_ID);

    await expect(
      fns.orderCertificate({
        caId: CA_ID,
        commonName: "web.example.com",
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        ttl: "30d"
      })
    ).rejects.toThrow(BadRequestError);
  });

  test("persistAndAttachIssuedCertificate aborts inside lock when request is no longer pending validation", async () => {
    const { fns, certificateDALCreate } = buildFns();
    const keys = await crypto.nativeCrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify"
    ]);
    const selfSigned = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name: "CN=web.example.com",
      notBefore: new Date("2026-01-01T00:00:00.000Z"),
      notAfter: new Date("2026-04-01T00:00:00.000Z"),
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      keys
    });
    client.downloadCertificate.mockResolvedValueOnce({
      certificatePem: selfSigned.toString("pem"),
      caBundlePem: selfSigned.toString("pem")
    });

    const findByIdForUpdate = vi.fn().mockResolvedValueOnce({
      id: REQUEST_ID,
      status: CertificateRequestStatus.ISSUED,
      certificateId: "already-attached"
    });
    const attachCertificateIfUnlinked = vi.fn();

    const result = await fns.persistAndAttachIssuedCertificate({
      caId: CA_ID,
      certificateRequest: { id: REQUEST_ID },
      zerosslCertificateId: ZEROSSL_CERT_ID,
      validityDays: ZEROSSL_VALIDITY_DAYS_90,
      certificateRequestDAL: { findByIdForUpdate, attachCertificateIfUnlinked },
      resourceMetadataDAL: { find: vi.fn(), insertMany: vi.fn() }
    });

    expect(result).toEqual({ attached: false });
    expect(certificateDALCreate).not.toHaveBeenCalled();
    expect(attachCertificateIfUnlinked).not.toHaveBeenCalled();
  });

  test("cancelPendingRequest allows local cancel when ZeroSSL returns 2803 (not found)", async () => {
    const { fns } = buildFns();
    const metadata = JSON.stringify({
      zerossl: {
        certificateId: ZEROSSL_CERT_ID,
        validityDays: ZEROSSL_VALIDITY_DAYS_90,
        orderPlacedAt: "2026-12-08T00:00:00.000Z"
      }
    });
    client.cancelCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({
        message: "ZeroSSL certificate not found",
        code: ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_FOUND
      })
    );
    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata })).resolves.toBeUndefined();
  });

  test("cancelPendingRequest refuses when 2833 read-back shows issued and allows when cancelled", async () => {
    const { fns } = buildFns();
    const metadata = JSON.stringify({
      zerossl: {
        certificateId: ZEROSSL_CERT_ID,
        validityDays: ZEROSSL_VALIDITY_DAYS_90,
        orderPlacedAt: "2026-12-08T00:00:00.000Z"
      }
    });

    client.cancelCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({
        message: "cannot cancel",
        code: ZEROSSL_ERROR_CODES.CERTIFICATE_CANNOT_BE_CANCELLED
      })
    );
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Issued
    });

    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata })).rejects.toThrow(/already issued/i);

    client.cancelCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({
        message: "cannot cancel",
        code: ZEROSSL_ERROR_CODES.CERTIFICATE_CANNOT_BE_CANCELLED
      })
    );
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Cancelled
    });

    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata })).resolves.toBeUndefined();
  });

  test("cancelPendingRequest refuses on 2909 (being issued) and 2834 (cancel failed)", async () => {
    const { fns } = buildFns();
    const metadata = JSON.stringify({
      zerossl: {
        certificateId: ZEROSSL_CERT_ID,
        validityDays: ZEROSSL_VALIDITY_DAYS_90,
        orderPlacedAt: "2026-12-08T00:00:00.000Z"
      }
    });

    client.cancelCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({
        message: "being issued",
        code: ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_REVOCABLE_BEING_ISSUED
      })
    );
    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata })).rejects.toThrow(/currently issuing/i);

    client.cancelCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({
        message: "ZeroSSL certificate cancellation failed",
        code: ZEROSSL_ERROR_CODES.FAILED_CANCELLING_CERTIFICATE
      })
    );
    client.getCertificate.mockRejectedValueOnce(new Error("read failed"));
    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata })).rejects.toThrow(/Try again later/);
  });

  test.each([
    ZEROSSL_ERROR_CODES.CERTIFICATE_CANNOT_BE_CANCELLED,
    ZEROSSL_ERROR_CODES.FAILED_CANCELLING_CERTIFICATE,
    ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_IN_REVOCABLE_STATE
  ])("cancelPendingRequest says the order is being issued when %s read-back shows pending_validation", async (code) => {
    const { fns } = buildFns();
    const metadata = JSON.stringify({
      zerossl: {
        certificateId: ZEROSSL_CERT_ID,
        validityDays: ZEROSSL_VALIDITY_DAYS_90,
        orderPlacedAt: "2026-12-08T00:00:00.000Z"
      }
    });
    client.cancelCertificate.mockRejectedValueOnce(new ZeroSslApiError({ message: "cannot cancel", code }));
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.PendingValidation
    });

    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata })).rejects.toThrow(
      `ZeroSSL is currently issuing certificate ${ZEROSSL_CERT_ID}, so it cannot be cancelled right now. Wait for issuance to complete and revoke it instead.`
    );
  });

  test("cancelPendingRequest treats 2907 as a state change and reads the status back", async () => {
    const { fns } = buildFns();
    const metadata = JSON.stringify({
      zerossl: {
        certificateId: ZEROSSL_CERT_ID,
        validityDays: ZEROSSL_VALIDITY_DAYS_90,
        orderPlacedAt: "2026-12-08T00:00:00.000Z"
      }
    });
    client.cancelCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({ message: "state change", code: ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_IN_REVOCABLE_STATE })
    );
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Issued });

    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata })).rejects.toThrow(/already issued/i);
    expect(client.getCertificate).toHaveBeenCalledWith(ZEROSSL_CERT_ID);
  });

  test("cancelPendingRequest keeps 2834 retryable when the read-back shows a draft", async () => {
    const { fns } = buildFns();
    const metadata = JSON.stringify({
      zerossl: {
        certificateId: ZEROSSL_CERT_ID,
        validityDays: ZEROSSL_VALIDITY_DAYS_90,
        orderPlacedAt: "2026-12-08T00:00:00.000Z"
      }
    });
    client.cancelCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({ message: "cancel failed", code: ZEROSSL_ERROR_CODES.FAILED_CANCELLING_CERTIFICATE })
    );
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Draft });

    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata })).rejects.toThrow(/Try again later/);
  });

  test("revokeCertificate maps reasons", async () => {
    const { fns } = buildFns();
    client.revokeCertificate.mockResolvedValueOnce(undefined);

    await fns.revokeCertificate({
      caId: CA_ID,
      serialNumber: SERIAL_NUMBER,
      reason: CrlReason.KEY_COMPROMISE
    });
    expect(client.revokeCertificate).toHaveBeenCalledWith(ZEROSSL_CERT_ID, ZeroSslRevocationReason.KeyCompromise);
  });

  test.each([
    [ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_IN_REVOCABLE_STATE, /not in a revocable state/i],
    [ZEROSSL_ERROR_CODES.CERTIFICATE_REVOCATION_TEMPORARILY_BLOCKED, /temporarily blocked/i],
    [ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_REVOCABLE_BEING_ISSUED, /currently being issued/i],
    [ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_REVOCABLE_ALREADY_REPLACED, /already been replaced/i]
  ] as const)("revokeCertificate surfaces ZeroSSL error code %s as 400", async (code, pattern) => {
    const { fns } = buildFns();
    client.revokeCertificate.mockRejectedValueOnce(new ZeroSslApiError({ message: "failed", code }));
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Issued });
    await expect(
      fns.revokeCertificate({ caId: CA_ID, serialNumber: SERIAL_NUMBER, reason: CrlReason.UNSPECIFIED })
    ).rejects.toThrow(pattern);
  });

  test("revokeCertificate treats a failed revoke as success when ZeroSSL reports the certificate revoked", async () => {
    const { fns } = buildFns();
    client.revokeCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({ message: "failed", code: ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_IN_REVOCABLE_STATE })
    );
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: "REVOKED" });

    await expect(
      fns.revokeCertificate({ caId: CA_ID, serialNumber: SERIAL_NUMBER, reason: CrlReason.UNSPECIFIED })
    ).resolves.toEqual({ alreadyRevoked: true });
    expect(client.getCertificate).toHaveBeenCalledWith(ZEROSSL_CERT_ID);
  });

  test("revokeCertificate keeps the revocation as this request's when the revoke response was lost", async () => {
    const { fns } = buildFns();
    client.revokeCertificate.mockRejectedValueOnce(new Error("socket hang up"));
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: "REVOKED" });

    await expect(
      fns.revokeCertificate({ caId: CA_ID, serialNumber: SERIAL_NUMBER, reason: CrlReason.UNSPECIFIED })
    ).resolves.toEqual({ alreadyRevoked: false });
  });

  test("revokeCertificate rethrows the mapped error when ZeroSSL still reports the certificate issued", async () => {
    const { fns } = buildFns();
    client.revokeCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({ message: "failed", code: ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_IN_REVOCABLE_STATE })
    );
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Issued });

    const revoke = fns.revokeCertificate({ caId: CA_ID, serialNumber: SERIAL_NUMBER, reason: CrlReason.UNSPECIFIED });
    await expect(revoke).rejects.toThrow(BadRequestError);
    await expect(revoke).rejects.toThrow(/not in a revocable state/i);
  });

  test("revokeCertificate rethrows the revoke error when the status read-back fails", async () => {
    const { fns } = buildFns();
    const revokeError = new Error("network down");
    client.revokeCertificate.mockRejectedValueOnce(revokeError);
    client.getCertificate.mockRejectedValueOnce(new Error("read failed"));

    await expect(
      fns.revokeCertificate({ caId: CA_ID, serialNumber: SERIAL_NUMBER, reason: CrlReason.UNSPECIFIED })
    ).rejects.toBe(revokeError);
  });

  test("createCertificateAuthority resolves dnsZones and rejects duplicate zones", async () => {
    const { fns, externalCaCreate } = buildFns();
    dnsGetZoneMock.mockResolvedValue({ id: "cf-zone-1", name: "example.com" });

    const ca = await fns.createCertificateAuthority({
      name: "zerossl-auto",
      projectId: PROJECT_ID,
      status: CaStatus.ACTIVE,
      configuration: {
        appConnectionId: CONN_ID,
        dnsZones: [
          {
            provider: AcmeDnsProvider.Cloudflare,
            appConnectionId: DNS_CONN_ID,
            hostedZoneId: "cf-zone-1"
          }
        ]
      },
      actor: { type: "user", id: "user-1", orgId: "org-1" } as unknown as Parameters<
        typeof fns.createCertificateAuthority
      >[0]["actor"]
    });

    expect(ca.configuration.dnsZones).toEqual([
      {
        provider: AcmeDnsProvider.Cloudflare,
        appConnectionId: DNS_CONN_ID,
        hostedZoneId: "cf-zone-1",
        zoneName: "example.com"
      }
    ]);
    expect(externalCaCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        configuration: {
          dnsZones: [
            {
              provider: AcmeDnsProvider.Cloudflare,
              appConnectionId: DNS_CONN_ID,
              hostedZoneId: "cf-zone-1",
              zoneName: "example.com"
            }
          ]
        }
      }),
      expect.anything()
    );

    await expect(
      fns.createCertificateAuthority({
        name: "zerossl-dup",
        projectId: PROJECT_ID,
        status: CaStatus.ACTIVE,
        configuration: {
          appConnectionId: CONN_ID,
          dnsZones: [
            {
              provider: AcmeDnsProvider.Cloudflare,
              appConnectionId: DNS_CONN_ID,
              hostedZoneId: "cf-zone-1"
            },
            {
              provider: AcmeDnsProvider.Cloudflare,
              appConnectionId: DNS_CONN_ID,
              hostedZoneId: "cf-zone-1"
            }
          ]
        },
        actor: { type: "user", id: "user-1", orgId: "org-1" } as unknown as Parameters<
          typeof fns.createCertificateAuthority
        >[0]["actor"]
      })
    ).rejects.toThrow(/linked more than once/i);
  });

  test("updateCertificateAuthority preserves dnsZones when omitted and clears them on empty array", async () => {
    const { fns, externalCaUpdate } = buildFns();
    dnsGetZoneMock.mockResolvedValue({ id: "cf-zone-1", name: "example.com" });
    const existingZone = {
      provider: AcmeDnsProvider.Cloudflare,
      appConnectionId: DNS_CONN_ID,
      hostedZoneId: "cf-zone-1",
      zoneName: "example.com"
    };
    await fns.createCertificateAuthority({
      name: "zerossl-dv",
      projectId: PROJECT_ID,
      status: CaStatus.ACTIVE,
      configuration: {
        appConnectionId: CONN_ID,
        dnsZones: [
          {
            provider: AcmeDnsProvider.Cloudflare,
            appConnectionId: DNS_CONN_ID,
            hostedZoneId: "cf-zone-1"
          }
        ]
      },
      actor: { type: "user", id: "user-1", orgId: "org-1" } as unknown as Parameters<
        typeof fns.createCertificateAuthority
      >[0]["actor"]
    });

    const kept = await fns.updateCertificateAuthority({
      id: CA_ID,
      status: CaStatus.DISABLED,
      actor: { type: "user", id: "user-1", orgId: "org-1" } as unknown as Parameters<
        typeof fns.updateCertificateAuthority
      >[0]["actor"]
    });
    expect(kept.configuration.dnsZones).toEqual([existingZone]);

    const cleared = await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: { appConnectionId: CONN_ID, dnsZones: [] },
      actor: { type: "user", id: "user-1", orgId: "org-1" } as unknown as Parameters<
        typeof fns.updateCertificateAuthority
      >[0]["actor"]
    });
    expect(cleared.configuration.dnsZones).toBeUndefined();
    expect(externalCaUpdate).toHaveBeenLastCalledWith(
      { caId: CA_ID, type: CaType.ZEROSSL },
      expect.objectContaining({ configuration: {} }),
      expect.anything()
    );
  });

  test("cancelPendingRequest cleans up tracked CNAME DCV records after cancelling upstream", async () => {
    const { fns } = buildFns();
    client.cancelCertificate.mockResolvedValueOnce(undefined);
    dnsDeleteCnameMock.mockResolvedValueOnce(undefined);

    const metadata = JSON.stringify({
      zerossl: {
        certificateId: ZEROSSL_CERT_ID,
        validityDays: ZEROSSL_VALIDITY_DAYS_90,
        orderPlacedAt: "2026-12-08T00:00:00.000Z",
        dcvRecords: [
          {
            provider: AcmeDnsProvider.Cloudflare,
            appConnectionId: DNS_CONN_ID,
            hostedZoneId: "cf-zone-1",
            zoneName: "example.com",
            fqdn: "_abc.example.com",
            target: "def.comodoca.com"
          }
        ]
      }
    });

    await fns.cancelPendingRequest({ caId: CA_ID, metadata });
    await vi.waitFor(() =>
      expect(dnsDeleteCnameMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          zoneId: "cf-zone-1",
          zoneName: "example.com",
          fqdn: "_abc.example.com",
          target: "def.comodoca.com"
        }),
        expect.anything()
      )
    );
  });
});

describe("ZeroSSL DNS CNAME cleanup retry", () => {
  const firstRecord = {
    provider: AcmeDnsProvider.Cloudflare,
    appConnectionId: DNS_CONN_ID,
    hostedZoneId: "cf-zone-root",
    zoneName: "example.com",
    fqdn: "_abc.example.com",
    target: "abc.comodoca.com"
  };
  const secondRecord = { ...firstRecord, fqdn: "_xyz.example.com", target: "xyz.comodoca.com" };

  const buildCleanupFns = () => {
    const queueServiceQueue = vi.fn().mockResolvedValue(undefined);
    const fns = ZeroSslCertificateAuthorityFns({
      connectionAccessService: {
        findById: vi.fn().mockResolvedValue({ id: DNS_CONN_ID, app: AppConnectionProvider.Cloudflare })
      },
      kmsDataKeyService: {},
      instanceConfigService: {},
      oidcIssuerService: {},
      gatewayConnectionService: {},
      gatewayRoutingService: {},
      keyStore: { acquireLock: vi.fn() },
      queueService: { queue: queueServiceQueue }
    } as unknown as Parameters<typeof ZeroSslCertificateAuthorityFns>[0]);
    return { fns, queueServiceQueue };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("cleanupDcvRecords enqueues one retry job with only the records whose delete failed", async () => {
    const { fns, queueServiceQueue } = buildCleanupFns();
    dnsDeleteCnameMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("DNS provider 503"));

    const failed = await fns.cleanupDcvRecords([firstRecord, secondRecord]);

    expect(failed).toEqual([secondRecord]);
    expect(queueServiceQueue).toHaveBeenCalledTimes(1);
    expect(queueServiceQueue).toHaveBeenCalledWith(
      QueueName.ZeroSslDcvCleanup,
      QueueJobs.ZeroSslDcvCleanup,
      { records: [secondRecord] },
      {
        jobId: expect.stringMatching(/^zerossl-dcv-cleanup-/) as string,
        attempts: ZEROSSL_DCV_CLEANUP_MAX_ATTEMPTS,
        backoff: { type: "exponential", delay: ZEROSSL_DCV_CLEANUP_RETRY_DELAY_MS },
        removeOnComplete: true,
        removeOnFail: true
      }
    );
  });

  test("cleanupDcvRecords enqueues nothing when every delete succeeds", async () => {
    const { fns, queueServiceQueue } = buildCleanupFns();
    dnsDeleteCnameMock.mockResolvedValue(undefined);

    const failed = await fns.cleanupDcvRecords([firstRecord, secondRecord]);

    expect(failed).toEqual([]);
    expect(queueServiceQueue).not.toHaveBeenCalled();
  });

  test("cleanupDcvRecords never throws when enqueueing the retry fails", async () => {
    const { fns, queueServiceQueue } = buildCleanupFns();
    dnsDeleteCnameMock.mockRejectedValueOnce(new Error("DNS provider 503"));
    queueServiceQueue.mockRejectedValueOnce(new Error("Redis down"));

    await expect(fns.cleanupDcvRecords([firstRecord])).resolves.toEqual([firstRecord]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/deleted manually: \[fqdn=_abc\.example\.com\]/));
  });

  test("retryDcvCleanup returns the records still failing and never enqueues", async () => {
    const { fns, queueServiceQueue } = buildCleanupFns();
    dnsDeleteCnameMock.mockRejectedValueOnce(new Error("DNS provider 503")).mockResolvedValueOnce(undefined);

    const remaining = await fns.retryDcvCleanup([firstRecord, secondRecord]);

    expect(remaining).toEqual([firstRecord]);
    expect(queueServiceQueue).not.toHaveBeenCalled();
  });
});

describe("ZeroSSL automated DNS CNAME domain validation", () => {
  const zones = [
    {
      provider: AcmeDnsProvider.Cloudflare,
      appConnectionId: DNS_CONN_ID,
      hostedZoneId: "cf-zone-root",
      zoneName: "example.com"
    },
    {
      provider: AcmeDnsProvider.Route53,
      appConnectionId: DNS_CONN_ID_2,
      hostedZoneId: "ZSUB",
      zoneName: "sub.example.com"
    }
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("matchZeroSslDcvRecords picks most specific zone and falls back on partial coverage or IPv4", () => {
    const matched = matchZeroSslDcvRecords(
      {
        id: ZEROSSL_CERT_ID,
        status: ZeroSslCertificateStatus.Draft,
        validation: {
          other_methods: {
            "api.sub.example.com": {
              cname_validation_p1: "_111.api.sub.example.com",
              cname_validation_p2: "111.comodoca.com"
            },
            "*.example.com": {
              cname_validation_p1: "_222.example.com",
              cname_validation_p2: "222.comodoca.com"
            }
          }
        }
      },
      zones
    );
    expect(matched.allCovered).toBe(true);
    expect(matched.records).toEqual([
      expect.objectContaining({ hostedZoneId: "ZSUB", provider: AcmeDnsProvider.Route53 }),
      expect.objectContaining({ hostedZoneId: "cf-zone-root", provider: AcmeDnsProvider.Cloudflare })
    ]);

    const partial = matchZeroSslDcvRecords(
      {
        id: ZEROSSL_CERT_ID,
        status: ZeroSslCertificateStatus.Draft,
        validation: {
          other_methods: {
            "app.example.com": {
              cname_validation_p1: "_111.app.example.com",
              cname_validation_p2: "111.comodoca.com"
            },
            "other.net": {
              cname_validation_p1: "_222.other.net",
              cname_validation_p2: "222.comodoca.com"
            }
          }
        }
      },
      zones
    );
    expect(partial.allCovered).toBe(false);
    expect(partial.records).toEqual([]);
    expect(partial.uncoveredDomains).toEqual(["other.net"]);

    const ipv4 = matchZeroSslDcvRecords(
      {
        id: ZEROSSL_CERT_ID,
        status: ZeroSslCertificateStatus.Draft,
        validation: {
          other_methods: {
            "203.0.113.10": {
              file_validation_url_http: "http://203.0.113.10/.well-known/pki-validation/a.txt"
            }
          }
        }
      },
      zones
    );
    expect(ipv4.allCovered).toBe(false);
    expect(ipv4.records).toEqual([]);
  });

  test("provisionAndVerifyCnameDcv creates CNAME, retries verifyDomains, and rolls back on write error", async () => {
    const dv = zeroSslDomainValidationFactory({
      connectionAccessService: {
        findById: vi.fn().mockResolvedValue({ id: "cf-conn-1", app: AppConnectionProvider.Cloudflare })
      },
      kmsDataKeyService: {},
      instanceConfigService: {},
      oidcIssuerService: {},
      gatewayConnectionService: {},
      gatewayRoutingService: {},
      keyStore: { acquireLock: vi.fn() }
    } as unknown as Parameters<typeof zeroSslDomainValidationFactory>[0]);

    const records = [
      {
        provider: AcmeDnsProvider.Cloudflare,
        appConnectionId: "cf-conn-1",
        hostedZoneId: "cf-zone-root",
        zoneName: "example.com",
        fqdn: "_abc.example.com",
        target: "def.comodoca.com"
      }
    ];

    dnsUpsertCnameMock.mockResolvedValueOnce(undefined);
    client.verifyDomains
      .mockRejectedValueOnce(new Error("CNAME not propagated"))
      .mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.PendingValidation });

    const okResult = await dv.provisionAndVerifyCnameDcv({
      records,
      caId: CA_ID,
      certificateId: ZEROSSL_CERT_ID,
      client: client as unknown as Parameters<typeof dv.provisionAndVerifyCnameDcv>[0]["client"],
      onProgress: vi.fn().mockResolvedValue(undefined),
      isCancelled: vi.fn().mockResolvedValue(false)
    });

    expect(okResult).toEqual({
      recordsWritten: true,
      challengeTriggered: true
    });
    expect(client.verifyDomains).toHaveBeenCalledTimes(2);
    expect(client.verifyDomains).toHaveBeenCalledWith(ZEROSSL_CERT_ID);

    dnsUpsertCnameMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("DNS write denied"));
    dnsDeleteCnameMock.mockResolvedValueOnce(undefined);

    const errResult = await dv.provisionAndVerifyCnameDcv({
      records: [records[0], { ...records[0], fqdn: "_xyz.example.com", target: "xyz.comodoca.com" }],
      caId: CA_ID,
      certificateId: ZEROSSL_CERT_ID,
      client: client as unknown as Parameters<typeof dv.provisionAndVerifyCnameDcv>[0]["client"],
      onProgress: vi.fn().mockResolvedValue(undefined),
      isCancelled: vi.fn().mockResolvedValue(false)
    });
    expect(errResult).toEqual({
      recordsWritten: false,
      challengeTriggered: false,
      error: "DNS write denied"
    });
    expect(dnsDeleteCnameMock).toHaveBeenCalledTimes(2);
    expect(dnsDeleteCnameMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fqdn: "_xyz.example.com", target: "xyz.comodoca.com" }),
      expect.anything()
    );
  });

  test("ensureDcvRecords stops when cancelled and returns only the records it wrote", async () => {
    const dv = zeroSslDomainValidationFactory({
      connectionAccessService: {
        findById: vi.fn().mockResolvedValue({ id: "cf-conn-1", app: AppConnectionProvider.Cloudflare })
      },
      kmsDataKeyService: {},
      instanceConfigService: {},
      oidcIssuerService: {},
      gatewayConnectionService: {},
      gatewayRoutingService: {},
      keyStore: { acquireLock: vi.fn() }
    } as unknown as Parameters<typeof zeroSslDomainValidationFactory>[0]);

    const first = {
      provider: AcmeDnsProvider.Cloudflare,
      appConnectionId: "cf-conn-1",
      hostedZoneId: "cf-zone-root",
      zoneName: "example.com",
      fqdn: "_abc.example.com",
      target: "def.comodoca.com"
    };
    const second = { ...first, fqdn: "_xyz.example.com", target: "xyz.comodoca.com" };

    const result = await dv.ensureDcvRecords([first, second], {
      isCancelled: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    });

    expect(result).toEqual({ written: [first], cancelled: true });
    expect(dnsUpsertCnameMock).toHaveBeenCalledTimes(1);
  });
});

describe("processZeroSslPendingValidationRequest", () => {
  const baseRequest = (orderPlacedAt = "2026-12-08T10:00:00.000Z"): TCertificateRequests =>
    ({
      id: REQUEST_ID,
      projectId: PROJECT_ID,
      caId: CA_ID,
      profileId: "prof-1",
      applicationId: null,
      status: CertificateRequestStatus.PENDING_VALIDATION,
      commonName: "example.com",
      altNames: null,
      keyUsages: [],
      extendedKeyUsages: [],
      keyAlgorithm: CertKeyAlgorithm.RSA_2048,
      signatureAlgorithm: "RSA-SHA256",
      encryptedPrivateKey: null,
      metadata: JSON.stringify({
        zerossl: {
          certificateId: ZEROSSL_CERT_ID,
          validityDays: ZEROSSL_VALIDITY_DAYS_90,
          orderPlacedAt,
          isRenewal: true,
          originalCertificateId: "55555555-5555-4555-8555-555555555555"
        }
      })
    }) as unknown as TCertificateRequests;

  const buildDeps = () => {
    const updateCertificateRequestStatus = vi.fn().mockResolvedValue(undefined);
    const updateMetadataIfPending = vi.fn().mockResolvedValue(true);
    const setPendingMessage = vi.fn().mockResolvedValue(undefined);
    const persistAndAttachIssuedCertificate = vi.fn();
    const cancelOrderBestEffort = vi
      .fn()
      .mockResolvedValue({ cancelled: true, outcome: ZeroSslCancelOutcome.Cancelled });
    const cleanupDcvRecords = vi.fn().mockResolvedValue(undefined);
    const ensureDcvRecords = vi.fn().mockResolvedValue(undefined);
    const queueCertificateEvent = vi.fn().mockResolvedValue(undefined);
    const notify = vi.fn().mockResolvedValue(undefined);

    const deps = {
      certificateAuthorityDAL: {
        findByIdWithAssociatedCa: vi.fn().mockResolvedValue({
          id: CA_ID,
          name: "zerossl-dv",
          projectId: PROJECT_ID,
          enableDirectIssuance: false,
          hasDeleteProtection: false,
          status: CaStatus.ACTIVE,
          externalCa: { id: "ext-1", type: CaType.ZEROSSL, appConnectionId: CONN_ID, configuration: {} }
        })
      },
      connectionAccessService: {
        findById: vi.fn().mockResolvedValue({
          id: CONN_ID,
          app: AppConnectionProvider.ZeroSSL,
          orgId: "org-1",
          projectId: null,
          encryptedCredentials: Buffer.from("")
        })
      },
      kmsDataKeyService: {},
      certificateRequestDAL: { updateMetadataIfPending, setPendingMessage },
      certificateRequestService: { updateCertificateRequestStatus },
      approvedRenewalAuditDeps: {},
      zerosslFns: { persistAndAttachIssuedCertificate, cancelOrderBestEffort, cleanupDcvRecords, ensureDcvRecords },
      projectDAL: { findById: vi.fn() },
      telemetryService: { sendPostHogEvents: vi.fn() },
      pkiAlertV2Queue: { queueCertificateEvent },
      certificateAlertEventEmitter: { notify },
      asyncIssuedCertificateDeps: {} as never
    } as unknown as TProcessZeroSslRequestDeps;

    return {
      deps,
      updateCertificateRequestStatus,
      updateMetadataIfPending,
      setPendingMessage,
      persistAndAttachIssuedCertificate,
      cancelOrderBestEffort,
      cleanupDcvRecords,
      ensureDcvRecords,
      queueCertificateEvent,
      notify
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("attaches issued certificate even past 24h and emits renewal audit/alerts once", async () => {
    const { deps, persistAndAttachIssuedCertificate, queueCertificateEvent, notify } = buildDeps();
    const oldPlacedAt = "2026-12-07T11:00:00.000Z";
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Issued
    });
    persistAndAttachIssuedCertificate.mockResolvedValueOnce({
      attached: true,
      certificateId: "issued-cert-1",
      certificatePem: "pem",
      certificateRequest: baseRequest(oldPlacedAt)
    });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest(oldPlacedAt));
    expect(result).toEqual({
      status: CertificateRequestStatus.ISSUED,
      certificateId: "issued-cert-1",
      orderStatus: ZeroSslCertificateStatus.Issued
    });
    expect(recordApprovedRenewalIssuedMock).toHaveBeenCalledTimes(1);
    expect(reportCertificateIssuedMock).toHaveBeenCalledTimes(1);
    expect(queueCertificateEvent).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(applyAsyncIssuedCertificateSettingsMock).toHaveBeenLastCalledWith(
      deps.asyncIssuedCertificateDeps,
      expect.objectContaining({ issuedCertificateId: "issued-cert-1", certificateRequestId: REQUEST_ID })
    );
  });

  test("skips post-commit side effects when concurrent run already attached or cancelled", async () => {
    const { deps, persistAndAttachIssuedCertificate, queueCertificateEvent, notify } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Issued
    });
    persistAndAttachIssuedCertificate.mockResolvedValueOnce({ attached: false });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest());
    expect(result.status).toBe(ZeroSslProcessorOutcome.Skipped);
    expect(recordApprovedRenewalIssuedMock).not.toHaveBeenCalled();
    expect(applyAsyncIssuedCertificateSettingsMock).not.toHaveBeenCalled();
    expect(queueCertificateEvent).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  test("rethrows an attach failure before 25h so the next poll retries", async () => {
    const { deps, persistAndAttachIssuedCertificate, updateCertificateRequestStatus } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Issued });
    persistAndAttachIssuedCertificate.mockRejectedValueOnce(new Error("download failed"));

    await expect(processZeroSslPendingValidationRequest(deps, baseRequest("2026-12-07T12:30:00.000Z"))).rejects.toThrow(
      "download failed"
    );
    expect(updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test("fails the request when an issued certificate still can't be attached after 25h", async () => {
    const { deps, persistAndAttachIssuedCertificate, updateCertificateRequestStatus, cleanupDcvRecords } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Issued });
    persistAndAttachIssuedCertificate.mockRejectedValueOnce(new Error("download failed"));

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest("2026-12-07T10:30:00.000Z"));
    expect(result.status).toBe(CertificateRequestStatus.FAILED);
    expect(updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage: expect.stringContaining(
          "Download it from your ZeroSSL account, or request a new certificate."
        ) as string
      })
    );
    expect(cleanupDcvRecords).toHaveBeenCalledTimes(1);
  });

  test("tells the user to revoke and reorder when Infisical generated the key and the attach never succeeded", async () => {
    const { deps, persistAndAttachIssuedCertificate, updateCertificateRequestStatus } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Issued });
    persistAndAttachIssuedCertificate.mockRejectedValueOnce(new Error("download failed"));

    await processZeroSslPendingValidationRequest(deps, {
      ...baseRequest("2026-12-07T10:30:00.000Z"),
      encryptedPrivateKey: Buffer.from("encrypted-key")
    } as TCertificateRequests);

    const { errorMessage } = updateCertificateRequestStatus.mock.calls[0][0] as { errorMessage: string };
    expect(errorMessage).toContain("Revoke it in ZeroSSL and request a new certificate.");
    expect(errorMessage).not.toContain("Download it from your ZeroSSL account");
  });

  test("marks terminal ZeroSSL statuses as FAILED", async () => {
    const { deps, updateCertificateRequestStatus } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Cancelled
    });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest());
    expect(result.status).toBe(CertificateRequestStatus.FAILED);
    expect(updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage: expect.stringContaining('"cancelled"') as string
      })
    );
  });

  test("cancels upstream and marks FAILED when draft exceeds 24h timeout", async () => {
    const { deps, cancelOrderBestEffort, updateCertificateRequestStatus } = buildDeps();
    const expiredPlacedAt = "2026-12-07T11:00:00.000Z";
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft
    });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest(expiredPlacedAt));
    expect(result.status).toBe(CertificateRequestStatus.FAILED);
    expect(cancelOrderBestEffort).toHaveBeenCalledWith({ caId: CA_ID, certificateId: ZEROSSL_CERT_ID });
    expect(updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage: expect.stringContaining("was cancelled") as string
      })
    );
  });

  test("updates metadata guardedly on draft and surfaces brand validation on pending_validation", async () => {
    const { deps, updateMetadataIfPending, setPendingMessage } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.PendingValidation,
      brand_validation: true
    });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest());
    expect(result.status).toBe(CertificateRequestStatus.PENDING_VALIDATION);
    expect(updateMetadataIfPending).toHaveBeenCalledTimes(1);
    expect(setPendingMessage).toHaveBeenCalledWith(REQUEST_ID, expect.stringContaining("brand validation review"));
  });

  test("marks request FAILED immediately when ZeroSSL returns 2803 (certificate not found)", async () => {
    const { deps, updateCertificateRequestStatus } = buildDeps();
    client.getCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({
        message: "not found",
        code: ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_FOUND
      })
    );

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest());
    expect(result.status).toBe(CertificateRequestStatus.FAILED);
    expect(updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage: expect.stringContaining("was not found in ZeroSSL") as string
      })
    );
  });

  test("marks request FAILED (timeout) when status check fails past 24h", async () => {
    const { deps, cancelOrderBestEffort, updateCertificateRequestStatus } = buildDeps();
    const expiredPlacedAt = "2026-12-07T11:00:00.000Z";
    client.getCertificate.mockRejectedValueOnce(
      new ZeroSslApiError({
        message: "inactive user",
        code: ZEROSSL_ERROR_CODES.INACTIVE_USER
      })
    );

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest(expiredPlacedAt));
    expect(result.status).toBe(CertificateRequestStatus.FAILED);
    expect(cancelOrderBestEffort).toHaveBeenCalledWith({ caId: CA_ID, certificateId: ZEROSSL_CERT_ID });
    expect(updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage: expect.stringContaining("timed out after 24 hours") as string
      })
    );
  });

  test("attaches certificate instead of failing when 24h timeout cancel reports already_issued", async () => {
    const { deps, cancelOrderBestEffort, persistAndAttachIssuedCertificate, updateCertificateRequestStatus } =
      buildDeps();
    const expiredPlacedAt = "2026-12-07T11:00:00.000Z";
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft
    });
    cancelOrderBestEffort.mockResolvedValueOnce({ cancelled: false, outcome: ZeroSslCancelOutcome.AlreadyIssued });
    persistAndAttachIssuedCertificate.mockResolvedValueOnce({
      attached: true,
      certificateId: "issued-cert-timeout",
      certificatePem: "pem",
      certificateRequest: baseRequest(expiredPlacedAt)
    });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest(expiredPlacedAt));
    expect(result).toEqual({
      status: CertificateRequestStatus.ISSUED,
      certificateId: "issued-cert-timeout",
      orderStatus: ZeroSslCertificateStatus.Issued
    });
    expect(updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test("keeps request pending_validation when 24h timeout cancel reports being_issued within the grace hour", async () => {
    const { deps, cancelOrderBestEffort, setPendingMessage, updateCertificateRequestStatus } = buildDeps();
    const expiredPlacedAt = "2026-12-07T11:30:00.000Z";
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft
    });
    cancelOrderBestEffort.mockResolvedValueOnce({ cancelled: false, outcome: ZeroSslCancelOutcome.BeingIssued });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest(expiredPlacedAt));
    expect(result.status).toBe(CertificateRequestStatus.PENDING_VALIDATION);
    expect(setPendingMessage).toHaveBeenCalledWith(REQUEST_ID, expect.stringContaining("currently issuing"));
    expect(updateCertificateRequestStatus).not.toHaveBeenCalled();
  });

  test.each([ZeroSslCancelOutcome.Retryable, ZeroSslCancelOutcome.Error])(
    "keeps request pending_validation when the 24h timeout cancel is %s within the grace hour",
    async (outcome) => {
      const { deps, cancelOrderBestEffort, setPendingMessage, updateCertificateRequestStatus, cleanupDcvRecords } =
        buildDeps();
      client.getCertificate.mockResolvedValueOnce({
        id: ZEROSSL_CERT_ID,
        status: ZeroSslCertificateStatus.Draft
      });
      cancelOrderBestEffort.mockResolvedValueOnce({ cancelled: false, outcome });

      const result = await processZeroSslPendingValidationRequest(deps, baseRequest("2026-12-07T11:30:00.000Z"));
      expect(result.status).toBe(CertificateRequestStatus.PENDING_VALIDATION);
      expect(setPendingMessage).toHaveBeenCalledWith(REQUEST_ID, expect.stringContaining("didn't respond. Retrying."));
      expect(updateCertificateRequestStatus).not.toHaveBeenCalled();
      expect(cleanupDcvRecords).not.toHaveBeenCalled();
    }
  );

  test("marks FAILED when the 24h timeout cancel still can't reach ZeroSSL past the grace hour", async () => {
    const { deps, cancelOrderBestEffort, updateCertificateRequestStatus } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft
    });
    cancelOrderBestEffort.mockResolvedValueOnce({ cancelled: false, outcome: ZeroSslCancelOutcome.Retryable });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest("2026-12-07T10:00:00.000Z"));
    expect(result.status).toBe(CertificateRequestStatus.FAILED);
    expect(updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: `ZeroSSL validation timed out after 24 hours. Cancel certificate ${ZEROSSL_CERT_ID} in ZeroSSL and submit a new request.`
      })
    );
  });

  test("marks FAILED when ZeroSSL is still issuing past the grace hour after the 24h timeout", async () => {
    const { deps, cancelOrderBestEffort, setPendingMessage, updateCertificateRequestStatus } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.PendingValidation
    });
    cancelOrderBestEffort.mockResolvedValueOnce({ cancelled: false, outcome: ZeroSslCancelOutcome.BeingIssued });

    const result = await processZeroSslPendingValidationRequest(deps, baseRequest("2026-12-07T10:00:00.000Z"));
    expect(result.status).toBe(CertificateRequestStatus.FAILED);
    expect(setPendingMessage).not.toHaveBeenCalled();
    expect(updateCertificateRequestStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CertificateRequestStatus.FAILED,
        errorMessage: `ZeroSSL validated certificate ${ZEROSSL_CERT_ID} but did not issue it within 25 hours, and it can't be cancelled. Check the certificate in ZeroSSL, revoke it there if it is issued later, and submit a new request.`
      })
    );
  });

  test("retries CNAME verification on draft when challengeTriggered is false and cleans up on issuance", async () => {
    const { deps, updateMetadataIfPending, setPendingMessage, persistAndAttachIssuedCertificate, cleanupDcvRecords } =
      buildDeps();
    const dcvRecords = [
      {
        provider: AcmeDnsProvider.Cloudflare,
        appConnectionId: DNS_CONN_ID,
        hostedZoneId: "cf-zone-1",
        zoneName: "example.com",
        fqdn: "_abc.example.com",
        target: "def.comodoca.com"
      }
    ];
    const reqWithDcv = {
      ...baseRequest(),
      metadata: JSON.stringify({
        zerossl: {
          certificateId: ZEROSSL_CERT_ID,
          validityDays: ZEROSSL_VALIDITY_DAYS_90,
          orderPlacedAt: "2026-12-08T10:00:00.000Z",
          dcvRecords,
          challengeTriggered: false
        }
      })
    } as unknown as TCertificateRequests;

    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Draft
    });
    client.verifyDomains.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.PendingValidation
    });

    const retryResult = await processZeroSslPendingValidationRequest(deps, reqWithDcv);
    expect(retryResult.status).toBe(CertificateRequestStatus.PENDING_VALIDATION);
    expect(client.verifyDomains).toHaveBeenCalledWith(ZEROSSL_CERT_ID);
    expect(updateMetadataIfPending).toHaveBeenCalledWith(
      REQUEST_ID,
      expect.stringContaining('"challengeTriggered":true')
    );
    expect(setPendingMessage).toHaveBeenCalledWith(REQUEST_ID, expect.stringContaining("validating and issuing"));
    expect(cleanupDcvRecords).not.toHaveBeenCalled();

    client.getCertificate.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.Issued
    });
    persistAndAttachIssuedCertificate.mockResolvedValueOnce({
      attached: true,
      certificateId: "issued-cert-dcv",
      certificatePem: "pem",
      certificateRequest: reqWithDcv
    });

    const issuedResult = await processZeroSslPendingValidationRequest(deps, reqWithDcv);
    expect(issuedResult.status).toBe(CertificateRequestStatus.ISSUED);
    expect(cleanupDcvRecords).toHaveBeenCalledWith(dcvRecords);
  });
  const buildInterruptedDcvRequest = (orderPlacedAt: string) =>
    ({
      ...baseRequest(),
      metadata: JSON.stringify({
        zerossl: {
          certificateId: ZEROSSL_CERT_ID,
          validityDays: ZEROSSL_VALIDITY_DAYS_90,
          orderPlacedAt,
          dcvRecords: [
            {
              provider: AcmeDnsProvider.Cloudflare,
              appConnectionId: DNS_CONN_ID,
              hostedZoneId: "cf-zone-1",
              zoneName: "example.com",
              fqdn: "_abc.example.com",
              target: "def.comodoca.com"
            }
          ]
        }
      })
    }) as unknown as TCertificateRequests;

  test("rewrites CNAME records and triggers validation when the issuance job died before recording the trigger", async () => {
    const { deps, ensureDcvRecords, updateMetadataIfPending } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Draft });
    client.verifyDomains.mockResolvedValueOnce({
      id: ZEROSSL_CERT_ID,
      status: ZeroSslCertificateStatus.PendingValidation
    });

    const result = await processZeroSslPendingValidationRequest(
      deps,
      buildInterruptedDcvRequest("2026-12-08T11:00:00.000Z")
    );

    expect(result.status).toBe(CertificateRequestStatus.PENDING_VALIDATION);
    expect(ensureDcvRecords).toHaveBeenCalledTimes(1);
    expect(client.verifyDomains).toHaveBeenCalledWith(ZEROSSL_CERT_ID);
    expect(updateMetadataIfPending).toHaveBeenCalledWith(
      REQUEST_ID,
      expect.stringContaining('"challengeTriggered":true')
    );
  });

  test("records challengeTriggered false after rewriting CNAME records when ZeroSSL can't validate yet", async () => {
    const { deps, ensureDcvRecords, updateMetadataIfPending } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Draft });
    client.verifyDomains.mockRejectedValueOnce(new Error("CNAME not found"));

    await processZeroSslPendingValidationRequest(deps, buildInterruptedDcvRequest("2026-12-08T11:00:00.000Z"));

    expect(ensureDcvRecords).toHaveBeenCalledTimes(1);
    expect(updateMetadataIfPending).toHaveBeenCalledWith(
      REQUEST_ID,
      expect.stringContaining('"challengeTriggered":false')
    );
  });

  test("removes rewritten CNAME records and skips validation when the request was cancelled during the rewrite", async () => {
    const { deps, ensureDcvRecords, updateMetadataIfPending, cleanupDcvRecords } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Draft });
    updateMetadataIfPending.mockResolvedValueOnce(false);
    const request = buildInterruptedDcvRequest("2026-12-08T11:00:00.000Z");

    const result = await processZeroSslPendingValidationRequest(deps, request);

    expect(ensureDcvRecords).toHaveBeenCalledTimes(1);
    expect(cleanupDcvRecords).toHaveBeenCalledWith([expect.objectContaining({ fqdn: "_abc.example.com" })]);
    expect(client.verifyDomains).not.toHaveBeenCalled();
    expect(result).toEqual({ status: ZeroSslProcessorOutcome.Skipped, reason: "request no longer pending" });
  });

  test("leaves a just-placed order to the issuance job that is still setting up CNAME validation", async () => {
    const { deps, ensureDcvRecords } = buildDeps();
    client.getCertificate.mockResolvedValueOnce({ id: ZEROSSL_CERT_ID, status: ZeroSslCertificateStatus.Draft });

    await processZeroSslPendingValidationRequest(deps, buildInterruptedDcvRequest("2026-12-08T11:58:00.000Z"));

    expect(ensureDcvRecords).not.toHaveBeenCalled();
    expect(client.verifyDomains).not.toHaveBeenCalled();
  });
});
