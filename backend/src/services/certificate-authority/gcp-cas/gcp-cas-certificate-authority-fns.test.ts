import * as x509 from "@peculiar/x509";
import { AxiosError, AxiosResponse } from "axios";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { BadRequestError, DatabaseError, GatewayTimeoutError, InternalServerError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { CertSubjectAlternativeNameType } from "@app/services/certificate-common/certificate-constants";
import { CertificateRequestCancelledError } from "@app/services/certificate-common/certificate-request-errors";
import { CertKeyAlgorithm, CrlReason } from "@app/services/certificate/certificate-types";

import { CaCapability, CaStatus, CaType } from "../certificate-authority-enums";
import { duplicateCaNameError } from "../certificate-authority-errors";
import {
  assertCaSupportsCustomExtensions,
  caAllowsOrderWithoutTtl,
  caIssuanceRequiresQueuedTtl,
  caIssuesFromCsr,
  caSignsCsrAsSent,
  caSupportsCapability,
  caUsesExternalIssuanceQueue
} from "../certificate-authority-maps";
import { CRL_REASON_TO_GCP_CAS_REVOCATION_REASON, GcpCasPoolTier } from "./gcp-cas-certificate-authority-enums";
import {
  buildGcpCasCertificateRequestBody,
  buildGcpCasKeyUsage,
  buildGcpCasLifetime,
  buildGcpCasSubject,
  buildGcpCasSubjectAltNames,
  GcpCasCertificateAuthorityFns,
  TGcpCasOperation,
  toGcpCasError
} from "./gcp-cas-certificate-authority-fns";

const { getMock, postMock } = vi.hoisted(() => ({
  getMock: vi.fn<(url: string, config?: unknown) => Promise<{ data: unknown }>>(),
  postMock: vi.fn<(url: string, body?: unknown, config?: unknown) => Promise<{ data: unknown }>>()
}));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/request", () => ({ request: { get: getMock, post: postMock } }));
vi.mock("@app/services/app-connection/app-connection-fns", () => ({
  decryptAppConnection: vi.fn().mockResolvedValue({ id: "connection-1", app: "gcp" })
}));
vi.mock("@app/services/app-connection/gcp/gcp-connection-fns", () => ({
  getGcpConnectionAuthToken: vi.fn().mockResolvedValue("access-token")
}));

const POOL = "projects/my-project/locations/us-central1/caPools/my-pool";
const CA_ID = "ca-1";
const CONNECTION_ID = "4f1d2a1e-8a43-4f0e-9d6f-2a8c1b7a9e10";
const REQUEST_SEED = "00000000-0000-4000-8000-000000000002";
const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

const googleError = (status: number, error?: { status?: string; message?: string; details?: { reason: string }[] }) =>
  new AxiosError(`Request failed with status code ${status}`, undefined, undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {},
    data: error ? { error: { code: status, ...error } } : undefined
  } as unknown as AxiosResponse);

const networkError = (code: string) => new AxiosError("socket hang up", code);

describe("Google Cloud CA Service request builder", () => {
  it("builds the subject from the request fields", () => {
    expect(
      buildGcpCasSubject({
        commonName: "web.example.com",
        organization: "Example",
        organizationalUnit: "Platform",
        country: "US",
        state: "California",
        locality: "San Francisco"
      })
    ).toEqual({
      commonName: "web.example.com",
      organization: "Example",
      organizationalUnit: "Platform",
      countryCode: "US",
      province: "California",
      locality: "San Francisco"
    });
  });

  it("takes the subject from the CSR over the request fields, as AWS Private CA does", async () => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
      name: "CN=csr.example.com, O=CSR Org, C=DE",
      keys,
      signingAlgorithm: ALG
    });

    expect(buildGcpCasSubject({ csr, commonName: "fields.example.com", organization: "Fields Org" })).toEqual({
      commonName: "csr.example.com",
      organization: "CSR Org",
      countryCode: "DE"
    });
  });

  it("leaves empty subject fields out", () => {
    expect(buildGcpCasSubject({ commonName: "", organization: undefined })).toEqual({});
  });

  it("sorts each SAN type into Google's field for it", () => {
    expect(
      buildGcpCasSubjectAltNames([
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "a.example.com" },
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "*.example.com" },
        { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "10.0.0.1" },
        { type: CertSubjectAlternativeNameType.EMAIL, value: "ops@example.com" },
        { type: CertSubjectAlternativeNameType.URI, value: "spiffe://example.com/web" }
      ])
    ).toEqual({
      dnsNames: ["a.example.com", "*.example.com"],
      ipAddresses: ["10.0.0.1"],
      emailAddresses: ["ops@example.com"],
      uris: ["spiffe://example.com/web"]
    });
  });

  it("refuses a UPN SAN rather than sending one Google might encode differently", () => {
    expect(() =>
      buildGcpCasSubjectAltNames([{ type: CertSubjectAlternativeNameType.UPN, value: "user@corp.example.com" }])
    ).toThrow(/can't request a UPN subject alternative name/);
  });

  it("maps key usages in both the legacy and the current form", () => {
    expect(
      buildGcpCasKeyUsage({
        keyUsages: ["digitalSignature", "non_repudiation", "keyEncipherment", "keyCertSign", "cRLSign"],
        extendedKeyUsages: []
      })
    ).toEqual({
      baseKeyUsage: {
        digitalSignature: true,
        contentCommitment: true,
        keyEncipherment: true,
        certSign: true,
        crlSign: true
      }
    });
  });

  it("puts extended key usages Google has no field for in unknownExtendedKeyUsages by OID", () => {
    expect(
      buildGcpCasKeyUsage({
        keyUsages: [],
        extendedKeyUsages: ["serverAuth", "client_auth", "codeSigning", "smartCardLogon", "anyExtendedKeyUsage"]
      })
    ).toEqual({
      extendedKeyUsage: { serverAuth: true, clientAuth: true, codeSigning: true },
      unknownExtendedKeyUsages: [
        { objectIdPath: [1, 3, 6, 1, 4, 1, 311, 20, 2, 2] },
        { objectIdPath: [2, 5, 29, 37, 0] }
      ]
    });
  });

  it("sends no key usage when none was requested, since an empty key usage extension is invalid", () => {
    expect(buildGcpCasKeyUsage({ keyUsages: [], extendedKeyUsages: [] })).toBeUndefined();
  });

  it("refuses an unknown key usage with a readable message", () => {
    expect(() => buildGcpCasKeyUsage({ keyUsages: ["signEverything"], extendedKeyUsages: [] })).toThrow(
      new BadRequestError({ message: "Unknown key usage 'signEverything'." })
    );
  });

  it.each([
    ["30d", "2592000s"],
    ["12h", "43200s"],
    ["90m", "5400s"],
    ["1y", "31557600s"]
  ])("turns a TTL of %s into a lifetime of %s", (ttl, lifetime) => {
    expect(buildGcpCasLifetime(ttl)).toBe(lifetime);
  });

  it.each(["", "soon", "-5d"])("refuses a TTL of '%s'", (ttl) => {
    expect(() => buildGcpCasLifetime(ttl)).toThrow(BadRequestError);
  });

  it("builds a config-mode body with the public key as base64 of its PEM", () => {
    const publicKeyPem = "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n";

    expect(
      buildGcpCasCertificateRequestBody({
        ttl: "30d",
        subject: { commonName: "web.example.com" },
        altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "web.example.com" }],
        keyUsages: ["digitalSignature"],
        extendedKeyUsages: ["serverAuth"],
        basicConstraints: null,
        publicKeyPem
      })
    ).toEqual({
      lifetime: "2592000s",
      config: {
        subjectConfig: {
          subject: { commonName: "web.example.com" },
          subjectAltName: { dnsNames: ["web.example.com"] }
        },
        publicKey: { format: "PEM", key: Buffer.from(publicKeyPem).toString("base64") },
        x509Config: {
          keyUsage: { baseKeyUsage: { digitalSignature: true }, extendedKeyUsage: { serverAuth: true } },
          caOptions: { isCa: false }
        }
      }
    });
  });

  it("refuses a CA certificate request", () => {
    expect(() =>
      buildGcpCasCertificateRequestBody({
        ttl: "30d",
        subject: { commonName: "sub-ca" },
        altNames: [],
        keyUsages: [],
        extendedKeyUsages: [],
        basicConstraints: { isCA: true },
        publicKeyPem: "pem"
      })
    ).toThrow(/issue only end-entity certificates/);
  });
});

describe("toGcpCasError", () => {
  it("names the API to enable when Google reports it disabled", () => {
    const error = toGcpCasError(
      googleError(403, {
        status: "PERMISSION_DENIED",
        message: "Certificate Authority Service API has not been used in project 123 before or it is disabled.",
        details: [{ reason: "SERVICE_DISABLED" }]
      }),
      "checkPool",
      POOL
    );

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toContain("privateca.googleapis.com) is not enabled on GCP project 'my-project'");
  });

  it("names the permission, the location and VPC perimeters on any other 403", () => {
    const error = toGcpCasError(
      googleError(403, { status: "PERMISSION_DENIED", message: "Permission 'privateca.caPools.get' denied." }),
      "checkPool",
      POOL
    );

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toContain("privateca.caPools.get");
    expect(error.message).toContain("location");
    expect(error.message).toContain("VPC Service Controls");
  });

  it("names the revoke permission when a revoke is denied", () => {
    const error = toGcpCasError(googleError(403, { status: "PERMISSION_DENIED" }), "revoke", `${POOL}/certificates/a`);

    expect(error.message).toContain("privateca.certificates.update");
  });

  it("says the pool was not found on a 404", () => {
    const error = toGcpCasError(googleError(404, { status: "NOT_FOUND", message: "not found" }), "checkPool", POOL);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toBe(
      `Google Cloud CA Service has no CA pool '${POOL}'. Check the project, location and pool ID in the CA pool name.`
    );
  });

  it("says the credentials were rejected on a 401", () => {
    expect(toGcpCasError(googleError(401, { status: "UNAUTHENTICATED" }), "issue", POOL).message).toContain(
      "rejected the GCP connection's credentials"
    );
  });

  it.each([
    ["INVALID_ARGUMENT", 400],
    ["FAILED_PRECONDITION", 400],
    ["OUT_OF_RANGE", 400],
    ["ALREADY_EXISTS", 409]
  ])("quotes Google's message for a %s refusal as a 400", (status, httpStatus) => {
    const error = toGcpCasError(
      googleError(httpStatus, { status, message: "Requested lifetime exceeds the pool's maximum." }),
      "issue",
      POOL
    );

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toBe(
      `Google Cloud CA Service refused to issue a certificate from CA pool '${POOL}' (${status}): Requested lifetime exceeds the pool's maximum.`
    );
  });

  it.each([
    ["a 429", googleError(429, { status: "RESOURCE_EXHAUSTED" })],
    ["a 500", googleError(500, { status: "INTERNAL" })],
    ["a 503", googleError(503, { status: "UNAVAILABLE" })],
    ["an ABORTED conflict", googleError(409, { status: "ABORTED" })]
  ])("treats %s as a temporary problem on Google's side", (_label, axiosError) => {
    const error = toGcpCasError(axiosError, "issue", POOL);

    expect(error).toBeInstanceOf(InternalServerError);
    expect(error.message).toContain("temporary problem on Google's side");
  });

  it("says Infisical could not reach Google on a network error", () => {
    const error = toGcpCasError(networkError("ECONNRESET"), "issue", POOL);

    expect(error).toBeInstanceOf(InternalServerError);
    expect(error.message).toContain("could not reach Google Cloud CA Service (privateca.googleapis.com, ECONNRESET)");
  });

  it("reports a timeout as a gateway timeout", () => {
    expect(toGcpCasError(networkError(AxiosError.ECONNABORTED), "issue", POOL)).toBeInstanceOf(GatewayTimeoutError);
  });

  it("passes an Infisical error through unchanged", () => {
    const original = new BadRequestError({ message: "from Infisical" });

    expect(toGcpCasError(original, "issue", POOL)).toBe(original);
  });

  it("never puts the access token in a message", () => {
    const axiosError = googleError(403, { status: "PERMISSION_DENIED", message: "denied" });
    axiosError.config = { headers: { Authorization: "Bearer secret-token" } } as never;

    expect(toGcpCasError(axiosError, "issue", POOL).message).not.toContain("secret-token");
  });

  it("reports an ETIMEDOUT with no answer from Google as a gateway timeout", () => {
    const certificateName = `${POOL}/certificates/a`;
    const error = toGcpCasError(networkError(AxiosError.ETIMEDOUT), "revoke", certificateName);

    expect(error).toBeInstanceOf(GatewayTimeoutError);
    expect(error.message).toBe(
      `Google Cloud CA Service did not respond within 30 seconds when Infisical tried to revoke certificate '${certificateName}'. Try again shortly.`
    );
  });

  it("treats a 409 that is neither ALREADY_EXISTS nor ABORTED as Google refusing the request, not as a server error", () => {
    const error = toGcpCasError(googleError(409, { message: "Conflict" }), "issue", POOL);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toContain(`refused to issue a certificate from CA pool '${POOL}' (HTTP 409)`);
  });

  it.fails.each([
    [
      "a 403 that is not about the API being off",
      googleError(403, {
        status: "PERMISSION_DENIED",
        message: `Permission 'privateca.caPools.get' denied on resource '//privateca.googleapis.com/${POOL}' (or it may not exist)`
      }),
      "checkPool"
    ],
    [
      "an INVALID_ARGUMENT refusal",
      googleError(400, {
        status: "INVALID_ARGUMENT",
        message: "The CreateCertificateRequest proto is invalid: subject.common_name exceeds 64 characters"
      }),
      "issue"
    ],
    [
      "a FAILED_PRECONDITION refusal",
      googleError(400, { status: "FAILED_PRECONDITION", message: "There are no enabled CAs in the CA pool" }),
      "issue"
    ],
    [
      "a 409 that is not ALREADY_EXISTS",
      googleError(409, { message: "Operation conflicted with another request on the CA pool" }),
      "issue"
    ]
  ] as [string, AxiosError, TGcpCasOperation][])(
    "keeps Google's own wording out of the message for %s, and logs it instead",
    (_label, axiosError, operation) => {
      const googleMessage = (axiosError.response?.data as { error: { message: string } } | undefined)?.error.message;
      vi.mocked(logger.warn).mockClear();

      const error = toGcpCasError(axiosError, operation, POOL);

      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ googleMessage }), expect.any(String));
      expect(error.message).not.toContain(googleMessage);
    }
  );
});

describe("Google Cloud CA Service revocation reasons", () => {
  it.each(Object.values(CrlReason))("maps %s to a Google revocation reason", (reason) => {
    expect(CRL_REASON_TO_GCP_CAS_REVOCATION_REASON[reason]).toBeDefined();
  });

  it.each([
    [CrlReason.UNSPECIFIED, "REVOCATION_REASON_UNSPECIFIED"],
    [CrlReason.CA_COMPROMISE, "CERTIFICATE_AUTHORITY_COMPROMISE"],
    [CrlReason.A_A_COMPROMISE, "ATTRIBUTE_AUTHORITY_COMPROMISE"],
    [CrlReason.CERTIFICATE_HOLD, "CERTIFICATE_HOLD"]
  ])("maps %s to %s", (reason, googleReason) => {
    expect(CRL_REASON_TO_GCP_CAS_REVOCATION_REASON[reason]).toBe(googleReason);
  });
});

describe("Google Cloud CA Service in the CA maps", () => {
  it("issues, renews and revokes, but carries no custom extensions", () => {
    expect(caSupportsCapability(CaType.GCP_CAS, CaCapability.ISSUE_CERTIFICATES)).toBe(true);
    expect(caSupportsCapability(CaType.GCP_CAS, CaCapability.RENEW_CERTIFICATES)).toBe(true);
    expect(caSupportsCapability(CaType.GCP_CAS, CaCapability.REVOKE_CERTIFICATES)).toBe(true);
    expect(caSupportsCapability(CaType.GCP_CAS, CaCapability.CUSTOM_EXTENSIONS)).toBe(false);
    expect(() => assertCaSupportsCustomExtensions(CaType.GCP_CAS, 1)).toThrow(
      /Google Cloud CA Service certificate authorities cannot carry custom extensions/
    );
  });

  it("issues from a CSR without signing it as sent, through the queue, with a required TTL", () => {
    expect(caIssuesFromCsr(CaType.GCP_CAS)).toBe(true);
    expect(caSignsCsrAsSent(CaType.GCP_CAS)).toBe(false);
    expect(caAllowsOrderWithoutTtl(CaType.GCP_CAS)).toBe(false);
    expect(caIssuanceRequiresQueuedTtl(CaType.GCP_CAS)).toBe(true);
    expect(caUsesExternalIssuanceQueue(CaType.GCP_CAS)).toBe(true);
  });
});

const storedCa = (
  overrides: { caPoolName?: string; appConnectionId?: string; status?: CaStatus; tier?: GcpCasPoolTier } = {}
) => ({
  id: CA_ID,
  name: "google-ca",
  projectId: "project-1",
  status: overrides.status ?? CaStatus.ACTIVE,
  enableDirectIssuance: false,
  hasDeleteProtection: false,
  externalCa: {
    id: "external-1",
    type: CaType.GCP_CAS,
    appConnectionId: overrides.appConnectionId ?? CONNECTION_ID,
    configuration: { caPoolName: overrides.caPoolName ?? POOL, tier: overrides.tier ?? GcpCasPoolTier.ENTERPRISE }
  }
});

const buildFns = (overrides: Record<string, unknown> = {}) => {
  const deps = {
    appConnectionDAL: { findById: vi.fn().mockResolvedValue({ id: CONNECTION_ID, app: "gcp" }), update: vi.fn() },
    appConnectionService: {
      validateAppConnectionUsageById: vi.fn().mockResolvedValue({ id: CONNECTION_ID, app: "gcp" })
    },
    certificateAuthorityDAL: {
      transaction: vi.fn((fn: (tx: unknown) => unknown) => fn("tx")),
      create: vi.fn().mockResolvedValue({ id: CA_ID }),
      updateById: vi.fn(),
      findByIdWithAssociatedCa: vi.fn().mockResolvedValue(storedCa()),
      findWithAssociatedCa: vi.fn()
    },
    externalCertificateAuthorityDAL: { create: vi.fn(), update: vi.fn() },
    certificateDAL: {
      transaction: vi.fn((fn: (tx: unknown) => unknown) => fn("tx")),
      create: vi.fn().mockResolvedValue({ id: "cert-1" }),
      findById: vi.fn(),
      updateById: vi.fn(),
      findOneLiveFirst: vi.fn()
    },
    certificateBodyDAL: { create: vi.fn() },
    certificateSecretDAL: { create: vi.fn() },
    kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
    kmsKeyService: {
      encryptWithKmsKey: vi.fn().mockResolvedValue(({ plainText }: { plainText: Buffer }) => ({
        cipherTextBlob: plainText
      }))
    },
    instanceConfigService: {},
    oidcIssuerService: { signToken: vi.fn() },
    ...overrides
  };
  return {
    fns: GcpCasCertificateAuthorityFns(deps as unknown as Parameters<typeof GcpCasCertificateAuthorityFns>[0]),
    deps
  };
};

const actor = {} as Parameters<
  ReturnType<typeof GcpCasCertificateAuthorityFns>["createCertificateAuthority"]
>[0]["actor"];

describe("GcpCasCertificateAuthorityFns.createCertificateAuthority", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });

  const create = (fns: ReturnType<typeof GcpCasCertificateAuthorityFns>) =>
    fns.createCertificateAuthority({
      name: "google-ca",
      projectId: "project-1",
      status: CaStatus.ACTIVE,
      configuration: { appConnectionId: CONNECTION_ID, caPoolName: POOL },
      actor
    });

  it("reads the pool once and stores the tier Google reports", async () => {
    getMock.mockResolvedValue({ data: { name: POOL, tier: "ENTERPRISE" } });
    const { fns, deps } = buildFns();

    const ca = await create(fns);

    expect(getMock).toHaveBeenCalledTimes(1);
    const [url, config] = getMock.mock.calls[0];
    expect(url).toBe(`https://privateca.googleapis.com/v1/${POOL}`);
    expect((config as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer access-token");
    expect(postMock).not.toHaveBeenCalled();
    expect(deps.externalCertificateAuthorityDAL.create).toHaveBeenCalledWith(
      {
        caId: CA_ID,
        appConnectionId: CONNECTION_ID,
        type: CaType.GCP_CAS,
        configuration: { caPoolName: POOL, tier: GcpCasPoolTier.ENTERPRISE }
      },
      "tx"
    );
    expect(ca.configuration).toEqual({ appConnectionId: CONNECTION_ID, caPoolName: POOL, tier: "enterprise" });
  });

  it("stores devops for a DevOps tier pool", async () => {
    getMock.mockResolvedValue({ data: { name: POOL, tier: "DEVOPS" } });
    const { fns, deps } = buildFns();

    await create(fns);

    expect(getMock).toHaveBeenCalledTimes(1);
    expect(deps.externalCertificateAuthorityDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ configuration: { caPoolName: POOL, tier: GcpCasPoolTier.DEVOPS } }),
      "tx"
    );
  });

  it("refuses a pool Google cannot find as a 400", async () => {
    getMock.mockRejectedValue(googleError(404, { status: "NOT_FOUND" }));
    const { fns, deps } = buildFns();

    await expect(create(fns)).rejects.toBeInstanceOf(BadRequestError);
    expect(deps.certificateAuthorityDAL.create).not.toHaveBeenCalled();
  });

  it("refuses an app connection that is not a GCP connection", async () => {
    const { fns } = buildFns({
      appConnectionDAL: { findById: vi.fn().mockResolvedValue({ id: CONNECTION_ID, app: "aws" }), update: vi.fn() }
    });

    await expect(create(fns)).rejects.toThrow(`App connection with ID '${CONNECTION_ID}' is not a GCP connection`);
    expect(getMock).not.toHaveBeenCalled();
  });

  it("refuses a CA name already in use with the duplicate-name message", async () => {
    getMock.mockResolvedValue({ data: { name: POOL, tier: "ENTERPRISE" } });
    const { fns, deps } = buildFns();
    deps.certificateAuthorityDAL.create.mockRejectedValue(
      new DatabaseError({ name: "Create certificate authority", error: { code: "23505" } })
    );

    await expect(create(fns)).rejects.toThrow(duplicateCaNameError("google-ca"));
    expect(deps.externalCertificateAuthorityDAL.create).not.toHaveBeenCalled();
  });

  it.each([
    ["no answer within the timeout", networkError(AxiosError.ECONNABORTED), GatewayTimeoutError],
    ["a 429", googleError(429, { status: "RESOURCE_EXHAUSTED" }), InternalServerError],
    ["a 503", googleError(503, { status: "UNAVAILABLE" }), InternalServerError]
  ])("writes no CA when Google's answer for the pool is %s", async (_label, axiosError, errorClass) => {
    getMock.mockRejectedValue(axiosError);
    const { fns, deps } = buildFns();

    await expect(create(fns)).rejects.toBeInstanceOf(errorClass);
    expect(deps.certificateAuthorityDAL.transaction).not.toHaveBeenCalled();
    expect(deps.certificateAuthorityDAL.create).not.toHaveBeenCalled();
  });
});

describe("GcpCasCertificateAuthorityFns.updateCertificateAuthority", () => {
  beforeEach(() => {
    getMock.mockReset();
  });

  it("keeps the stored tier without calling Google when the pool and connection are unchanged", async () => {
    const { fns, deps } = buildFns();

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: { appConnectionId: CONNECTION_ID, caPoolName: POOL },
      actor
    });

    expect(getMock).not.toHaveBeenCalled();
    expect(deps.appConnectionService.validateAppConnectionUsageById).toHaveBeenCalled();
    expect(deps.externalCertificateAuthorityDAL.update).toHaveBeenCalledWith(
      { caId: CA_ID, type: CaType.GCP_CAS },
      { appConnectionId: CONNECTION_ID, configuration: { caPoolName: POOL, tier: GcpCasPoolTier.ENTERPRISE } },
      "tx"
    );
  });

  const newPool = "projects/my-project/locations/us-east1/caPools/other-pool";

  it("checks a new pool with Google and stores the tier it reports", async () => {
    getMock.mockResolvedValue({ data: { name: newPool, tier: "DEVOPS" } });
    const { fns, deps } = buildFns();

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: { appConnectionId: CONNECTION_ID, caPoolName: newPool },
      actor
    });

    expect(getMock).toHaveBeenCalledWith(`https://privateca.googleapis.com/v1/${newPool}`, expect.anything());
    expect(deps.externalCertificateAuthorityDAL.update).toHaveBeenCalledWith(
      { caId: CA_ID, type: CaType.GCP_CAS },
      { appConnectionId: CONNECTION_ID, configuration: { caPoolName: newPool, tier: GcpCasPoolTier.DEVOPS } },
      "tx"
    );
  });

  it("keeps the stored pool when Google's answer for the new pool is refused", async () => {
    getMock.mockResolvedValue({
      data: { name: newPool, tier: "ENTERPRISE", issuancePolicy: { allowedIssuanceModes: {} } }
    });
    const { fns, deps } = buildFns();

    await expect(
      fns.updateCertificateAuthority({
        id: CA_ID,
        configuration: { appConnectionId: CONNECTION_ID, caPoolName: newPool },
        actor
      })
    ).rejects.toThrow(/does not allow config-based issuance/);
    expect(deps.externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
  });

  const otherConnectionId = "9b2e4c6a-1d3f-4a5b-8c7d-0e1f2a3b4c5d";

  it("checks the pool with Google again when only the connection changes, and stores the tier it reports", async () => {
    getMock.mockResolvedValue({ data: { name: POOL, tier: "DEVOPS" } });
    const { fns, deps } = buildFns();

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: { appConnectionId: otherConnectionId, caPoolName: POOL },
      actor
    });

    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledWith(`https://privateca.googleapis.com/v1/${POOL}`, expect.anything());
    expect(deps.externalCertificateAuthorityDAL.update).toHaveBeenCalledWith(
      { caId: CA_ID, type: CaType.GCP_CAS },
      { appConnectionId: otherConnectionId, configuration: { caPoolName: POOL, tier: GcpCasPoolTier.DEVOPS } },
      "tx"
    );
  });

  it("refuses a connection of another project, checked against the CA's project, without calling Google or writing anything", async () => {
    const { fns, deps } = buildFns();
    deps.appConnectionService.validateAppConnectionUsageById.mockRejectedValue(
      new BadRequestError({
        message: `You cannot connect project App Connection with ID "${otherConnectionId}" from project with ID "project-2" to project with ID "project-1"`
      })
    );

    await expect(
      fns.updateCertificateAuthority({
        id: CA_ID,
        configuration: { appConnectionId: otherConnectionId, caPoolName: POOL },
        actor
      })
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(deps.appConnectionService.validateAppConnectionUsageById).toHaveBeenCalledWith(
      AppConnection.GCP,
      { connectionId: otherConnectionId, projectId: "project-1" },
      actor
    );
    expect(getMock).not.toHaveBeenCalled();
    expect(deps.externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
    expect(deps.certificateAuthorityDAL.updateById).not.toHaveBeenCalled();
  });
});

describe("GcpCasCertificateAuthorityFns.orderCertificate", () => {
  let caKeys: CryptoKeyPair;

  beforeAll(async () => {
    caKeys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
  });

  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });

  // Signs a certificate for the public key in the request body, as Google would.
  const issueFor = async (body: { config: { publicKey: { key: string } } }, name: string) => {
    const publicKey = new x509.PublicKey(Buffer.from(body.config.publicKey.key, "base64").toString());
    const certificate = await x509.X509CertificateGenerator.create({
      serialNumber: "0a1b",
      subject: "CN=web.example.com",
      issuer: "CN=Google Issuing CA",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2027-01-01"),
      publicKey,
      signingKey: caKeys.privateKey,
      signingAlgorithm: ALG
    });
    return { name, pemCertificate: certificate.toString("pem"), pemCertificateChain: ["ISSUER PEM\n", "ROOT PEM\n"] };
  };

  const certificateName = `${POOL}/certificates/infisical-${REQUEST_SEED}`;

  const order = (fns: ReturnType<typeof GcpCasCertificateAuthorityFns>, extra: Record<string, unknown> = {}) =>
    fns.orderCertificate({
      caId: CA_ID,
      idempotencyKey: REQUEST_SEED,
      commonName: "web.example.com",
      altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "web.example.com" }],
      validity: { ttl: "30d" },
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
      ...extra
    });

  it("issues in config mode with IDs derived from the request and stores Google's certificate name", async () => {
    postMock.mockImplementation(async (_url, body) => ({
      data: await issueFor(body as { config: { publicKey: { key: string } } }, certificateName)
    }));
    const { fns, deps } = buildFns();

    const result = await order(fns);

    const [url, body, config] = postMock.mock.calls[0];
    const { params } = config as { params: { certificateId: string; requestId: string } };
    const sentBody = body as ReturnType<typeof buildGcpCasCertificateRequestBody>;
    expect(url).toBe(`https://privateca.googleapis.com/v1/${POOL}/certificates`);
    expect(params.certificateId).toBe(`infisical-${REQUEST_SEED}`);
    expect(params.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(sentBody.lifetime).toBe("2592000s");
    expect(sentBody.config.subjectConfig).toEqual({
      subject: { commonName: "web.example.com" },
      subjectAltName: { dnsNames: ["web.example.com"] }
    });
    expect(deps.certificateDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({
        serialNumber: "0a1b",
        commonName: "web.example.com",
        externalMetadata: { type: CaType.GCP_CAS, certificateName }
      }),
      "tx"
    );
    expect(deps.certificateBodyDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ encryptedCertificateChain: Buffer.from("ISSUER PEM\nROOT PEM") }),
      "tx"
    );
    expect(deps.certificateSecretDAL.create).toHaveBeenCalled();
    expect(result.certificateChain).toBe("ISSUER PEM\nROOT PEM");
    expect(result.privateKey).toContain("PRIVATE KEY");
  });

  it("sends the same IDs on every attempt of one issuance", async () => {
    postMock.mockRejectedValue(googleError(400, { status: "INVALID_ARGUMENT" }));
    const { fns } = buildFns();

    await order(fns).catch(() => undefined);
    await order(fns).catch(() => undefined);

    expect(postMock.mock.calls[0][2]).toEqual(postMock.mock.calls[1][2]);
  });

  it("reads back the certificate Google already issued for this request and uses it when the key matches", async () => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
      name: "CN=web.example.com",
      keys,
      signingAlgorithm: ALG
    });
    postMock.mockImplementation(async (_url, body) => {
      const issued = await issueFor(body as { config: { publicKey: { key: string } } }, certificateName);
      getMock.mockResolvedValue({ data: issued });
      throw googleError(409, { status: "ALREADY_EXISTS", message: "Certificate already exists." });
    });
    const { fns, deps } = buildFns();

    const result = await order(fns, { csr: csr.toString("pem") });

    expect(getMock).toHaveBeenCalledWith(`https://privateca.googleapis.com/v1/${certificateName}`, expect.anything());
    expect(result.serialNumber).toBe("0a1b");
    expect(result.privateKey).toBe("");
    expect(deps.certificateSecretDAL.create).not.toHaveBeenCalled();
  });

  it("refuses a read-back certificate issued for a different key", async () => {
    const otherKeys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const otherSpki = Buffer.from(await crypto.subtle.exportKey("spki", otherKeys.publicKey));
    const otherPem = `-----BEGIN PUBLIC KEY-----\n${otherSpki.toString("base64")}\n-----END PUBLIC KEY-----\n`;
    postMock.mockRejectedValue(googleError(409, { status: "ALREADY_EXISTS" }));
    getMock.mockResolvedValue({
      data: await issueFor(
        { config: { publicKey: { key: Buffer.from(otherPem).toString("base64") } } },
        certificateName
      )
    });
    const { fns, deps } = buildFns();

    await expect(order(fns)).rejects.toThrow(/with a different key pair/);
    expect(deps.certificateDAL.create).not.toHaveBeenCalled();
  });

  it("refuses a CSR whose signature does not match its key", async () => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({ name: "CN=a", keys, signingAlgorithm: ALG });
    const der = Buffer.from(csr.rawData);
    der[der.length - 5] = (der[der.length - 5] + 1) % 256;
    const { fns } = buildFns();

    await expect(order(fns, { csr: der.toString("base64") })).rejects.toThrow(/signature does not match/);
    expect(postMock).not.toHaveBeenCalled();
  });

  it("stores nothing when the request was cancelled while Google issued it", async () => {
    postMock.mockImplementation(async (_url, body) => ({
      data: await issueFor(body as { config: { publicKey: { key: string } } }, certificateName)
    }));
    const { fns, deps } = buildFns();

    await expect(order(fns, { isCancelled: vi.fn().mockResolvedValue(true) })).rejects.toBeInstanceOf(
      CertificateRequestCancelledError
    );
    expect(deps.certificateDAL.create).not.toHaveBeenCalled();
  });

  it("refuses to issue from a disabled CA", async () => {
    const { fns, deps } = buildFns();
    deps.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue(storedCa({ status: CaStatus.DISABLED }));

    await expect(order(fns)).rejects.toThrow("CA is disabled");
    expect(postMock).not.toHaveBeenCalled();
  });

  describe("from a DevOps tier pool", () => {
    const buildDevOpsFns = () => {
      const built = buildFns();
      built.deps.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue(
        storedCa({ tier: GcpCasPoolTier.DEVOPS })
      );
      return built;
    };

    it.each([
      ["a certificate name", true],
      ["no certificate name", false]
    ])("issues from a response with %s and stores no Google certificate name", async (_label, hasName) => {
      postMock.mockImplementation(async (_url, body) => {
        const { name, pemCertificate, pemCertificateChain } = await issueFor(
          body as { config: { publicKey: { key: string } } },
          `${POOL}/certificates/devops-1`
        );
        return { data: { ...(hasName && { name }), pemCertificate, pemCertificateChain } };
      });
      const { fns, deps } = buildDevOpsFns();

      const result = await order(fns);

      expect(result.serialNumber).toBe("0a1b");
      expect(postMock.mock.calls[0][2]).toMatchObject({ params: { certificateId: `infisical-${REQUEST_SEED}` } });
      expect(getMock).not.toHaveBeenCalled();
      const [created] = deps.certificateDAL.create.mock.calls[0] as [Record<string, unknown>];
      expect(created).not.toHaveProperty("externalMetadata");
      expect(deps.certificateBodyDAL.create).toHaveBeenCalled();
    });

    it("fails a repeat Google answers ALREADY_EXISTS without reading the certificate back", async () => {
      postMock.mockRejectedValue(
        googleError(409, { status: "ALREADY_EXISTS", message: "Requested entity already exists" })
      );
      const { fns, deps } = buildDevOpsFns();

      await expect(order(fns)).rejects.toThrow(
        new BadRequestError({
          message: `Google Cloud CA Service may already have issued this certificate from CA pool '${POOL}', but a DevOps tier pool keeps no copy Infisical can read back. Request the certificate again.`
        })
      );
      expect(getMock).not.toHaveBeenCalled();
      expect(deps.certificateDAL.create).not.toHaveBeenCalled();
    });
  });
});

describe("GcpCasCertificateAuthorityFns.revokeCertificate", () => {
  const certificateName = `${POOL}/certificates/infisical-${REQUEST_SEED}`;

  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });

  const buildRevokeFns = (externalMetadata: unknown = { type: CaType.GCP_CAS, certificateName }) => {
    const built = buildFns();
    built.deps.certificateDAL.findOneLiveFirst.mockResolvedValue({ id: "cert-1", externalMetadata });
    return built;
  };

  const revoke = (fns: ReturnType<typeof GcpCasCertificateAuthorityFns>) =>
    fns.revokeCertificate({ caId: CA_ID, serialNumber: "0a1b", reason: CrlReason.KEY_COMPROMISE });

  it("revokes the stored certificate name with Google's reason", async () => {
    postMock.mockResolvedValue({ data: {} });
    const { fns } = buildRevokeFns();

    await expect(revoke(fns)).resolves.toEqual({ alreadyRevoked: false });
    const [url, body] = postMock.mock.calls[0];
    const { reason, requestId } = body as { reason: string; requestId: string };
    expect(url).toBe(`https://privateca.googleapis.com/v1/${certificateName}:revoke`);
    expect(reason).toBe("KEY_COMPROMISE");
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("treats a certificate Google had already revoked as revoked", async () => {
    postMock.mockRejectedValue(googleError(400, { status: "FAILED_PRECONDITION", message: "already revoked" }));
    getMock.mockResolvedValue({
      data: { name: certificateName, revocationDetails: { revocationState: "SUPERSEDED" } }
    });
    const { fns } = buildRevokeFns();

    await expect(revoke(fns)).resolves.toEqual({ alreadyRevoked: true });
  });

  it("surfaces the refusal as a 400 when the read-back shows the certificate is not revoked", async () => {
    postMock.mockRejectedValue(googleError(400, { status: "FAILED_PRECONDITION", message: "nope" }));
    getMock.mockResolvedValue({ data: { name: certificateName } });
    const { fns } = buildRevokeFns();

    await expect(revoke(fns)).rejects.toThrow(
      `Google Cloud CA Service refused to revoke certificate '${certificateName}' (FAILED_PRECONDITION): nope.`
    );
  });

  it("does not read back after a permission error", async () => {
    postMock.mockRejectedValue(googleError(403, { status: "PERMISSION_DENIED", message: "denied" }));
    const { fns } = buildRevokeFns();

    await expect(revoke(fns)).rejects.toThrow(/privateca\.certificates\.update/);
    expect(getMock).not.toHaveBeenCalled();
  });

  it("refuses a certificate with no Google certificate name", async () => {
    const { fns } = buildRevokeFns(null);

    await expect(revoke(fns)).rejects.toThrow(/has no Google Cloud CA Service certificate name/);
    expect(postMock).not.toHaveBeenCalled();
  });
});
