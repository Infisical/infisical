import { createPublicKey, generateKeyPairSync } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { AxiosError, AxiosResponse, InternalAxiosRequestConfig } from "axios";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AppConnectionProvider, GcpClient } from "@app/domains/platform/app-connections/ce/module";
import { createRequestClient } from "@app/lib/config/request";
import { BadRequestError, DatabaseError, GatewayTimeoutError, InternalServerError } from "@app/lib/errors";
import { CertSubjectAlternativeNameType } from "@app/services/certificate-common/certificate-constants";
import {
  CaOrderOutcomeUnknownError,
  CertificateRequestCancelledError,
  ExternalCaPendingError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";
import { CertKeyAlgorithm, CrlReason } from "@app/services/certificate/certificate-types";

import { CaStatus, CaType } from "../certificate-authority-enums";
import { duplicateCaNameError } from "../certificate-authority-errors";
import { GcpCasPoolTier } from "./gcp-cas-certificate-authority-enums";
import {
  buildGcpCasCertificateRequestBody,
  buildGcpCasKeyUsage,
  buildGcpCasLifetime,
  buildGcpCasSubject,
  buildGcpCasSubjectAltNames,
  GcpCasCertificateAuthorityFns,
  toGcpCasError
} from "./gcp-cas-certificate-authority-fns";

const { getMock, postMock } = vi.hoisted(() => ({
  getMock: vi.fn<(url: string, config?: unknown) => Promise<{ data: unknown }>>(),
  postMock: vi.fn<(url: string, body?: unknown, config?: unknown) => Promise<{ data: unknown }>>()
}));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { get: getMock, post: postMock }
}));
vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>();
  vi.spyOn(actual.GcpClient.prototype, "getAccessToken").mockResolvedValue("access-token");
  return actual;
});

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

  it("maps CA certificate basicConstraints including pathLength 0", () => {
    const base = {
      ttl: "30d",
      subject: { commonName: "sub-ca" },
      altNames: [],
      keyUsages: ["keyCertSign", "cRLSign"],
      extendedKeyUsages: [],
      publicKeyPem: "pem"
    };

    expect(
      buildGcpCasCertificateRequestBody({ ...base, basicConstraints: { isCA: true, pathLength: 0 } }).config.x509Config
        .caOptions
    ).toEqual({ isCa: true, maxIssuerPathLength: 0 });

    expect(
      buildGcpCasCertificateRequestBody({ ...base, basicConstraints: { isCA: true, pathLength: 2 } }).config.x509Config
        .caOptions
    ).toEqual({ isCa: true, maxIssuerPathLength: 2 });

    expect(
      buildGcpCasCertificateRequestBody({ ...base, basicConstraints: { isCA: true } }).config.x509Config.caOptions
    ).toEqual({ isCa: true });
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

  it.each([
    [
      "checkPool",
      POOL,
      `Google denied the GCP connection permission to check CA pool '${POOL}': Permission denied on resource project my-project. Check that the project and location in the CA pool name exist. Google answers this way when either doesn't. Also check that the connection's service account has privateca.caPools.get on the CA pool, and that no VPC Service Controls perimeter blocks Infisical.`
    ],
    [
      "issue",
      POOL,
      `Google denied the GCP connection permission to issue a certificate from CA pool '${POOL}': Permission denied on resource project my-project. Check that the connection's service account has privateca.certificates.create on the CA pool and that no VPC Service Controls perimeter blocks Infisical.`
    ],
    [
      "readCertificate",
      `${POOL}/certificates/a`,
      `Google denied the GCP connection permission to read certificate '${POOL}/certificates/a': Permission denied on resource project my-project. Check that the connection's service account has privateca.certificates.get on the CA pool and that no VPC Service Controls perimeter blocks Infisical. Google Cloud CA Service already issued this certificate. Revoke it there if you won't use it, then request the certificate again.`
    ],
    [
      "revoke",
      `${POOL}/certificates/a`,
      `Google denied the GCP connection permission to revoke certificate '${POOL}/certificates/a': Permission denied on resource project my-project. Check that the connection's service account has privateca.certificates.update on the CA pool and that no VPC Service Controls perimeter blocks Infisical.`
    ]
  ] as const)("names only the causes of a 403 that can hold for the %s call", (operation, resourceName, message) => {
    const error = toGcpCasError(
      googleError(403, { status: "PERMISSION_DENIED", message: "Permission denied on resource project my-project." }),
      operation,
      resourceName
    );

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toBe(message);
  });

  it.each(["issue", "readCertificate", "revoke"] as const)(
    "doesn't send the user to check the pool name's location on a 403 for the %s call, which uses a pool name Google already accepted",
    (operation) => {
      const error = toGcpCasError(
        googleError(403, { status: "PERMISSION_DENIED", message: "denied" }),
        operation,
        POOL
      );

      expect(error.message).not.toContain("location in the CA pool name");
    }
  );

  it("says the pool was not found on a 404", () => {
    const error = toGcpCasError(googleError(404, { status: "NOT_FOUND", message: "not found" }), "checkPool", POOL);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toBe(
      `Google Cloud CA Service has no CA pool '${POOL}'. Check the project, location and pool ID in the CA pool name.`
    );
  });

  it("says the pool may have been deleted since the CA was saved on a 404 while issuing", () => {
    const error = toGcpCasError(googleError(404, { status: "NOT_FOUND", message: "not found" }), "issue", POOL);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toBe(
      `Google Cloud CA Service has no CA pool '${POOL}'. The pool may have been deleted since this certificate authority was saved. Update the certificate authority to use an existing CA pool.`
    );
  });

  it.each([
    ["the two characters backslash and n", "\\n"],
    ["a line break", "\n"]
  ])("quotes a refusal Google split over lines with %s as one line", (_label, lineBreak) => {
    const error = toGcpCasError(
      googleError(400, {
        status: "INVALID_ARGUMENT",
        message: `The CreateCertificateRequest proto is invalid:${lineBreak}  * certificate.config.subject_config.subject.common_name: Field \`common_name\` exceeds maximum length of \`64\` specified in RFC 5280.`
      }),
      "issue",
      POOL
    );

    expect(error.message).toBe(
      `Google Cloud CA Service refused to issue a certificate from CA pool '${POOL}' (INVALID_ARGUMENT): The CreateCertificateRequest proto is invalid: certificate.config.subject_config.subject.common_name: Field \`common_name\` exceeds maximum length of \`64\` specified in RFC 5280.`
    );
    expect(error.message).not.toContain("\\n");
    expect(error.message).not.toContain("\n");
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
  ])("treats %s on a read as a temporary problem on Google's side", (_label, axiosError) => {
    const error = toGcpCasError(axiosError, "checkPool", POOL);

    expect(error).toBeInstanceOf(InternalServerError);
    expect(error.message).toContain("temporary problem on Google's side");
  });

  it("says Infisical could not reach Google on a network error during a read", () => {
    const error = toGcpCasError(networkError("ECONNRESET"), "checkPool", POOL);

    expect(error).toBeInstanceOf(InternalServerError);
    expect(error.message).toContain("could not reach Google Cloud CA Service (privateca.googleapis.com, ECONNRESET)");
  });

  it("reports a timeout on a read as a gateway timeout", () => {
    expect(toGcpCasError(networkError(AxiosError.ECONNABORTED), "checkPool", POOL)).toBeInstanceOf(GatewayTimeoutError);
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

const ORG_ID = "org-1";
const actor = { org: { id: ORG_ID } } as unknown as Parameters<
  ReturnType<typeof GcpCasCertificateAuthorityFns>["createCertificateAuthority"]
>[0]["actor"];

const connectionAccess = (stored: { app: string; orgId: string }) => ({
  findById: vi.fn().mockResolvedValue({ id: CONNECTION_ID, ...stored }),
  reveal: vi.fn().mockResolvedValue({ id: CONNECTION_ID, ...stored }),
  saveRefreshedCredentials: vi.fn(),
  connectForProject: vi.fn().mockResolvedValue({ id: CONNECTION_ID, app: "gcp" })
});

const buildFns = (overrides: Record<string, unknown> = {}) => {
  const deps = {
    connectionAccessService: connectionAccess({ app: "gcp", orgId: ORG_ID }),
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

describe("GcpCasCertificateAuthorityFns.createCertificateAuthority", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });

  const create = (
    fns: ReturnType<typeof GcpCasCertificateAuthorityFns>,
    grantCreatorAccess = vi.fn<(caId: string, tx: unknown) => Promise<void>>().mockResolvedValue(undefined)
  ) =>
    fns.createCertificateAuthority({
      name: "google-ca",
      projectId: "project-1",
      status: CaStatus.ACTIVE,
      configuration: { appConnectionId: CONNECTION_ID, caPoolName: POOL },
      actor,
      grantCreatorAccess
    });

  it("reads the pool and checks for an enabled CA, then stores the tier Google reports", async () => {
    getMock
      .mockResolvedValueOnce({ data: { name: POOL, tier: "ENTERPRISE" } })
      .mockResolvedValueOnce({ data: { certificateAuthorities: [{ state: "ENABLED" }] } });
    const { fns, deps } = buildFns();

    const ca = await create(fns);

    expect(getMock).toHaveBeenCalledTimes(2);
    const [url, config] = getMock.mock.calls[0];
    expect(url).toBe(`https://privateca.googleapis.com/v1/${POOL}`);
    expect((config as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer access-token");
    expect(getMock.mock.calls[1][0]).toBe(`https://privateca.googleapis.com/v1/${POOL}/certificateAuthorities`);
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

  it("grants the creator Admin in the transaction that saves the CA, so a failed grant saves nothing", async () => {
    getMock
      .mockResolvedValueOnce({ data: { name: POOL, tier: "ENTERPRISE" } })
      .mockResolvedValueOnce({ data: { certificateAuthorities: [{ state: "ENABLED" }] } });
    const { fns, deps } = buildFns();
    const grantFailure = new Error("grant failed");
    const grantCreatorAccess = vi.fn<(caId: string, tx: unknown) => Promise<void>>().mockRejectedValue(grantFailure);

    await expect(create(fns, grantCreatorAccess)).rejects.toBe(grantFailure);

    expect(grantCreatorAccess).toHaveBeenCalledWith(CA_ID, "tx");
    expect(deps.certificateAuthorityDAL.create).toHaveBeenCalledWith(expect.anything(), "tx");
    await expect(deps.certificateAuthorityDAL.transaction.mock.results[0].value).rejects.toBe(grantFailure);
  });

  it("refuses a pool with no enabled certificate authorities as a 400", async () => {
    getMock
      .mockResolvedValueOnce({ data: { name: POOL, tier: "ENTERPRISE" } })
      .mockResolvedValueOnce({ data: { certificateAuthorities: [] } });
    const { fns, deps } = buildFns();

    await expect(create(fns)).rejects.toThrow(/has no enabled certificate authorities/);
    expect(deps.certificateAuthorityDAL.create).not.toHaveBeenCalled();
  });

  it("stores devops for a DevOps tier pool", async () => {
    getMock
      .mockResolvedValueOnce({ data: { name: POOL, tier: "DEVOPS" } })
      .mockResolvedValueOnce({ data: { certificateAuthorities: [{ state: "ENABLED" }] } });
    const { fns, deps } = buildFns();

    await create(fns);

    expect(getMock).toHaveBeenCalledTimes(2);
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
      connectionAccessService: connectionAccess({ app: "aws", orgId: ORG_ID })
    });

    await expect(create(fns)).rejects.toThrow(`App connection with ID '${CONNECTION_ID}' is not a GCP connection`);
    expect(getMock).not.toHaveBeenCalled();
  });

  it("returns 404 for another organization's non-GCP app connection without revealing its type", async () => {
    const { fns } = buildFns({
      connectionAccessService: connectionAccess({ app: "aws", orgId: "other-org" })
    });

    await expect(create(fns)).rejects.toThrow(
      `App connection with ID '${CONNECTION_ID}' not found in this organization.`
    );
    expect(getMock).not.toHaveBeenCalled();
  });

  it("refuses a CA name already in use with the duplicate-name message", async () => {
    getMock
      .mockResolvedValueOnce({ data: { name: POOL, tier: "ENTERPRISE" } })
      .mockResolvedValueOnce({ data: { certificateAuthorities: [{ state: "ENABLED" }] } });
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
    expect(deps.connectionAccessService.connectForProject).toHaveBeenCalled();
    expect(deps.externalCertificateAuthorityDAL.update).toHaveBeenCalledWith(
      { caId: CA_ID, type: CaType.GCP_CAS },
      { appConnectionId: CONNECTION_ID, configuration: { caPoolName: POOL, tier: GcpCasPoolTier.ENTERPRISE } },
      "tx"
    );
  });

  const newPool = "projects/my-project/locations/us-east1/caPools/other-pool";

  it("checks a new pool with Google and stores it", async () => {
    getMock
      .mockResolvedValueOnce({ data: { name: newPool, tier: "ENTERPRISE" } })
      .mockResolvedValueOnce({ data: { certificateAuthorities: [{ state: "ENABLED" }] } });
    const { fns, deps } = buildFns();

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: { appConnectionId: CONNECTION_ID, caPoolName: newPool },
      actor
    });

    expect(getMock).toHaveBeenCalledWith(`https://privateca.googleapis.com/v1/${newPool}`, expect.anything());
    expect(deps.externalCertificateAuthorityDAL.update).toHaveBeenCalledWith(
      { caId: CA_ID, type: CaType.GCP_CAS },
      { appConnectionId: CONNECTION_ID, configuration: { caPoolName: newPool, tier: GcpCasPoolTier.ENTERPRISE } },
      "tx"
    );
  });

  it.each([
    ["an Enterprise", GcpCasPoolTier.ENTERPRISE, "DEVOPS", /is a DevOps tier pool.*created on an Enterprise tier pool/],
    ["a DevOps", GcpCasPoolTier.DEVOPS, "ENTERPRISE", /is an Enterprise tier pool.*created on a DevOps tier pool/]
  ])("refuses to move %s tier CA to a pool of the other tier", async (_label, storedTier, reportedTier, message) => {
    getMock
      .mockResolvedValueOnce({ data: { name: newPool, tier: reportedTier } })
      .mockResolvedValueOnce({ data: { certificateAuthorities: [{ state: "ENABLED" }] } });
    const { fns, deps } = buildFns();
    deps.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue(storedCa({ tier: storedTier }));

    const update = fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: { appConnectionId: CONNECTION_ID, caPoolName: newPool },
      actor
    });

    await expect(update).rejects.toBeInstanceOf(BadRequestError);
    await expect(update).rejects.toThrow(message);
    expect(deps.externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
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

  it("checks the pool with Google again when only the connection changes", async () => {
    getMock
      .mockResolvedValueOnce({ data: { name: POOL, tier: "ENTERPRISE" } })
      .mockResolvedValueOnce({ data: { certificateAuthorities: [{ state: "ENABLED" }] } });
    const { fns, deps } = buildFns();

    await fns.updateCertificateAuthority({
      id: CA_ID,
      configuration: { appConnectionId: otherConnectionId, caPoolName: POOL },
      actor
    });

    expect(getMock).toHaveBeenCalledTimes(2);
    expect(getMock).toHaveBeenCalledWith(`https://privateca.googleapis.com/v1/${POOL}`, expect.anything());
    expect(deps.externalCertificateAuthorityDAL.update).toHaveBeenCalledWith(
      { caId: CA_ID, type: CaType.GCP_CAS },
      { appConnectionId: otherConnectionId, configuration: { caPoolName: POOL, tier: GcpCasPoolTier.ENTERPRISE } },
      "tx"
    );
  });

  it("refuses a connection of another project, checked against the CA's project, without calling Google or writing anything", async () => {
    const { fns, deps } = buildFns();
    deps.connectionAccessService.connectForProject.mockRejectedValue(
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
    expect(deps.connectionAccessService.connectForProject).toHaveBeenCalledWith(
      AppConnectionProvider.GCP,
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

    const sentParams = postMock.mock.calls.map(([, , config]) => (config as { params: unknown }).params);
    expect(sentParams[0]).toEqual(sentParams[1]);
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

  type TSubmission = { sentToPool?: string; certificateName?: string; privateKey?: string };

  const { ENTERPRISE, DEVOPS } = GcpCasPoolTier;

  const buildTierFns = (tier: GcpCasPoolTier) => {
    const built = buildFns();
    built.deps.certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValue(storedCa({ tier }));
    return built;
  };

  const notConfirmed = (reason: string) =>
    `Google Cloud CA Service didn't confirm the certificate request for CA pool '${POOL}' (${reason}).`;
  const enterpriseNotConfirmed = (reason: string) =>
    `${notConfirmed(reason)} If it issued the certificate, it's '${certificateName}'.`;
  const devOpsNotConfirmed = (reason: string) =>
    `${notConfirmed(reason)} It may have issued the certificate, but a DevOps tier pool keeps no copy Infisical can read back, so Infisical didn't ask again in case that issued a second one. Request the certificate again if you still need it.`;
  const unreachable = `Infisical could not reach Google Cloud CA Service (ECONNREFUSED) to issue a certificate from CA pool '${POOL}'.`;
  const turnedAway = (reason: string) =>
    `Google Cloud CA Service turned the certificate request for CA pool '${POOL}' away for now (${reason}).`;
  const tlsMessage =
    "Infisical couldn't verify the HTTPS certificate of Google Cloud CA Service (CERT_HAS_EXPIRED), so the certificate request wasn't sent.";

  type TOutcome = "retryable" | "outcomeUnknown" | "failed";
  const CREATE_FAILURES: [string, GcpCasPoolTier, () => Error, TOutcome, string, boolean][] = [
    ["a connection refused", ENTERPRISE, () => networkError("ECONNREFUSED"), "retryable", unreachable, true],
    ["a connection refused", DEVOPS, () => networkError("ECONNREFUSED"), "retryable", unreachable, true],
    [
      "a 429",
      ENTERPRISE,
      () => googleError(429, { status: "RESOURCE_EXHAUSTED" }),
      "retryable",
      turnedAway("HTTP 429 RESOURCE_EXHAUSTED"),
      true
    ],
    [
      "a 429",
      DEVOPS,
      () => googleError(429, { status: "RESOURCE_EXHAUSTED" }),
      "retryable",
      turnedAway("HTTP 429 RESOURCE_EXHAUSTED"),
      true
    ],
    [
      "an ABORTED conflict",
      ENTERPRISE,
      () => googleError(409, { status: "ABORTED" }),
      "retryable",
      turnedAway("HTTP 409 ABORTED"),
      false
    ],
    [
      "an ABORTED conflict",
      DEVOPS,
      () => googleError(409, { status: "ABORTED" }),
      "retryable",
      turnedAway("HTTP 409 ABORTED"),
      false
    ],
    ["a TLS verification failure", ENTERPRISE, () => networkError("CERT_HAS_EXPIRED"), "failed", tlsMessage, false],
    ["a TLS verification failure", DEVOPS, () => networkError("CERT_HAS_EXPIRED"), "failed", tlsMessage, false],
    [
      "a timeout",
      ENTERPRISE,
      () => networkError(AxiosError.ECONNABORTED),
      "retryable",
      enterpriseNotConfirmed("no answer within 30 seconds"),
      false
    ],
    [
      "a timeout",
      DEVOPS,
      () => networkError(AxiosError.ECONNABORTED),
      "outcomeUnknown",
      devOpsNotConfirmed("no answer within 30 seconds"),
      false
    ],
    [
      "a connection reset",
      ENTERPRISE,
      () => networkError("ECONNRESET"),
      "retryable",
      enterpriseNotConfirmed("ECONNRESET"),
      true
    ],
    [
      "a connection reset",
      DEVOPS,
      () => networkError("ECONNRESET"),
      "outcomeUnknown",
      devOpsNotConfirmed("ECONNRESET"),
      false
    ],
    [
      "a 500",
      ENTERPRISE,
      () => googleError(500, { status: "INTERNAL" }),
      "retryable",
      enterpriseNotConfirmed("HTTP 500 INTERNAL"),
      true
    ],
    [
      "a 500",
      DEVOPS,
      () => googleError(500, { status: "INTERNAL" }),
      "outcomeUnknown",
      devOpsNotConfirmed("HTTP 500 INTERNAL"),
      false
    ],
    [
      "a 503",
      ENTERPRISE,
      () => googleError(503, { status: "UNAVAILABLE" }),
      "retryable",
      enterpriseNotConfirmed("HTTP 503 UNAVAILABLE"),
      true
    ],
    [
      "a 503",
      DEVOPS,
      () => googleError(503, { status: "UNAVAILABLE" }),
      "outcomeUnknown",
      devOpsNotConfirmed("HTTP 503 UNAVAILABLE"),
      false
    ],
    [
      "an INVALID_ARGUMENT refusal",
      ENTERPRISE,
      () => googleError(400, { status: "INVALID_ARGUMENT", message: "bad lifetime" }),
      "failed",
      `Google Cloud CA Service refused to issue a certificate from CA pool '${POOL}' (INVALID_ARGUMENT): bad lifetime.`,
      false
    ],
    [
      "an INVALID_ARGUMENT refusal",
      DEVOPS,
      () => googleError(400, { status: "INVALID_ARGUMENT", message: "bad lifetime" }),
      "failed",
      `Google Cloud CA Service refused to issue a certificate from CA pool '${POOL}' (INVALID_ARGUMENT): bad lifetime.`,
      false
    ]
  ];

  it.each(CREATE_FAILURES)(
    "classifies %s from the create call on the %s tier",
    async (_label, tier, makeError, outcome, message, resendsInCall) => {
      const failure = makeError();
      postMock.mockRejectedValue(failure);
      const { fns, deps } = buildTierFns(tier);

      const error = await order(fns).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe(message);
      expect(error instanceof RetryableCaError).toBe(outcome === "retryable");
      expect(error instanceof CaOrderOutcomeUnknownError).toBe(outcome === "outcomeUnknown");
      expect(postMock).toHaveBeenCalledTimes(1);
      expect(getMock).not.toHaveBeenCalled();
      expect(deps.certificateDAL.create).not.toHaveBeenCalled();

      const { "axios-retry": inCallRetry } = postMock.mock.calls[0][2] as {
        "axios-retry": { retryCondition: (axiosError: AxiosError) => boolean };
      };
      expect(inCallRetry.retryCondition(failure as AxiosError), "whether the request client resends the create").toBe(
        resendsInCall
      );
    }
  );

  it("saves the generated key right before the create and the certificate name right after it, before reading or storing anything", async () => {
    postMock.mockImplementation(async (_url, body) => ({
      data: await issueFor(body as { config: { publicKey: { key: string } } }, certificateName)
    }));
    const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);
    const { fns, deps } = buildFns();

    const result = await order(fns, { onSubmitted });

    expect(onSubmitted.mock.calls).toEqual([
      [{ privateKey: result.privateKey, sentToPool: POOL }],
      [{ sentToPool: POOL, certificateName }]
    ]);
    const [keySaved, nameSaved] = onSubmitted.mock.invocationCallOrder;
    expect(keySaved).toBeLessThan(postMock.mock.invocationCallOrder[0]);
    expect(nameSaved).toBeGreaterThan(postMock.mock.invocationCallOrder[0]);
    expect(nameSaved).toBeLessThan(deps.certificateDAL.create.mock.invocationCallOrder[0]);
  });

  it("saves the certificate name before reading back a certificate Google already issued", async () => {
    postMock.mockRejectedValue(googleError(409, { status: "ALREADY_EXISTS" }));
    getMock.mockRejectedValue(googleError(503, { status: "UNAVAILABLE" }));
    const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);
    const { fns } = buildFns();

    await expect(order(fns, { onSubmitted })).rejects.toBeInstanceOf(ExternalCaPendingError);

    expect(onSubmitted).toHaveBeenLastCalledWith({ sentToPool: POOL, certificateName });
    expect(onSubmitted.mock.invocationCallOrder.at(-1)).toBeLessThan(getMock.mock.invocationCallOrder[0]);
  });

  it("checks the request is still pending right before the create, and asks Google for nothing when it isn't", async () => {
    const onSubmitted = vi
      .fn<(submission: TSubmission) => Promise<void>>()
      .mockRejectedValue(new CertificateRequestCancelledError());
    const { fns, deps } = buildFns();

    await expect(order(fns, { onSubmitted })).rejects.toBeInstanceOf(CertificateRequestCancelledError);

    expect(onSubmitted).toHaveBeenCalledTimes(1);
    expect(postMock).not.toHaveBeenCalled();
    expect(deps.certificateDAL.create).not.toHaveBeenCalled();
  });

  it("checks a CSR request is still pending right before the create, with no key to save", async () => {
    const keys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
      name: "CN=web.example.com",
      keys,
      signingAlgorithm: ALG
    });
    postMock.mockImplementation(async (_url, body) => ({
      data: await issueFor(body as { config: { publicKey: { key: string } } }, certificateName)
    }));
    const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);
    const { fns } = buildFns();

    await order(fns, { csr: csr.toString("pem"), onSubmitted });

    expect(onSubmitted.mock.calls).toEqual([[{ sentToPool: POOL }], [{ sentToPool: POOL, certificateName }]]);
    expect(onSubmitted.mock.invocationCallOrder[0]).toBeLessThan(postMock.mock.invocationCallOrder[0]);
  });

  it("issues the certificate with the key the first run saved when the first run lost Google's answer", async () => {
    let issuedOnFirstRun: Awaited<ReturnType<typeof issueFor>> | undefined;
    postMock.mockImplementationOnce(async (_url, body) => {
      issuedOnFirstRun = await issueFor(body as { config: { publicKey: { key: string } } }, certificateName);
      throw googleError(503, { status: "UNAVAILABLE" });
    });
    postMock.mockRejectedValueOnce(googleError(409, { status: "ALREADY_EXISTS" }));
    getMock.mockImplementation(async () => ({ data: issuedOnFirstRun }));
    const { fns, deps } = buildFns();
    const firstRun: TSubmission[] = [];
    const secondRun: TSubmission[] = [];

    await expect(
      order(fns, {
        onSubmitted: async (submission: TSubmission) => {
          firstRun.push(submission);
        }
      })
    ).rejects.toBeInstanceOf(RetryableCaError);
    expect(firstRun, "the first run keeps the mark, since Google may have issued").toEqual([
      { privateKey: firstRun[0].privateKey, sentToPool: POOL }
    ]);
    const savedKey = firstRun[0].privateKey!;
    const result = await order(fns, {
      resume: { privateKey: savedKey, sentToPool: firstRun[0].sentToPool },
      onSubmitted: async (submission: TSubmission) => {
        secondRun.push(submission);
      }
    });

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(result.privateKey).toBe(savedKey);
    expect(Buffer.from(new x509.X509Certificate(result.certificate).publicKey.rawData)).toEqual(
      createPublicKey(savedKey).export({ format: "der", type: "spki" })
    );
    expect(secondRun, "the second run reads back and records the certificate name").toEqual([
      { sentToPool: POOL, certificateName }
    ]);
    expect(deps.certificateDAL.create).toHaveBeenCalledTimes(1);
  });

  const savedKeyPair = () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }) as string;
    return {
      privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }) as string,
      body: { config: { publicKey: { key: Buffer.from(publicKeyPem).toString("base64") } } }
    };
  };

  it("reads back the certificate a saved name points to with the saved key, without asking Google to issue again", async () => {
    const { privateKeyPem, body } = savedKeyPair();
    getMock.mockResolvedValue({ data: await issueFor(body, certificateName) });
    const onSubmitted = vi.fn();
    const { fns, deps } = buildFns();

    const result = await order(fns, {
      resume: { sentToPool: POOL, certificateName, privateKey: privateKeyPem },
      onSubmitted
    });

    expect(postMock).not.toHaveBeenCalled();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(getMock).toHaveBeenCalledWith(`https://privateca.googleapis.com/v1/${certificateName}`, expect.anything());
    expect(result.privateKey).toBe(privateKeyPem);
    expect(deps.certificateDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ externalMetadata: { type: CaType.GCP_CAS, certificateName } }),
      "tx"
    );
  });

  const OLD_POOL = "projects/my-project/locations/us-east1/caPools/old-pool";
  const nameInOldPool = `${OLD_POOL}/certificates/infisical-${REQUEST_SEED}`;

  it.each([
    [
      "a saved certificate name",
      ENTERPRISE,
      { sentToPool: OLD_POOL, certificateName: nameInOldPool },
      `This certificate authority now points to a different CA pool than the one certificate '${nameInOldPool}' was issued from. Revoke it there if you won't use it, then request the certificate again.`
    ],
    [
      "a create sent with no answer saved",
      ENTERPRISE,
      { sentToPool: OLD_POOL },
      `An earlier attempt sent the certificate request to CA pool '${OLD_POOL}', but this certificate authority now points to CA pool '${POOL}'. If Google Cloud CA Service issued it, it's certificate '${nameInOldPool}'. Revoke it there if you won't use it, then request the certificate again.`
    ],
    [
      "a create sent with no answer saved",
      DEVOPS,
      { sentToPool: OLD_POOL },
      `An earlier attempt sent the certificate request to CA pool '${OLD_POOL}', but this certificate authority now points to CA pool '${POOL}'. Google Cloud CA Service may have issued the certificate there, but a DevOps tier pool keeps no copy Infisical can read back. Request the certificate again if you still need it.`
    ]
  ])(
    "refuses %s from a pool the CA no longer points to on the %s tier, without calling Google",
    async (_label, tier, resume, message) => {
      const { privateKeyPem } = savedKeyPair();
      const { fns, deps } = buildTierFns(tier);
      const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);

      const error = await order(fns, { resume: { ...resume, privateKey: privateKeyPem }, onSubmitted }).catch(
        (caught: unknown) => caught
      );

      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe(message);
      expect(getMock).not.toHaveBeenCalled();
      expect(postMock).not.toHaveBeenCalled();
      expect(onSubmitted).not.toHaveBeenCalled();
      expect(deps.certificateDAL.create).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["a 503", () => googleError(503, { status: "UNAVAILABLE" }), "HTTP 503 UNAVAILABLE"],
    ["a 429", () => googleError(429, { status: "RESOURCE_EXHAUSTED" }), "HTTP 429 RESOURCE_EXHAUSTED"],
    ["a timeout", () => networkError(AxiosError.ECONNABORTED), "no answer within 30 seconds"],
    ["a connection refused", () => networkError("ECONNREFUSED"), "ECONNREFUSED"]
  ])("waits instead of failing when reading back an issued certificate hits %s", async (_label, makeError, reason) => {
    getMock.mockRejectedValue(makeError());
    const { fns, deps } = buildFns();

    const error = await order(fns, { resume: { sentToPool: POOL, certificateName } }).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(ExternalCaPendingError);
    expect((error as ExternalCaPendingError).message).toBe(
      `Waiting to read certificate '${certificateName}' back from Google Cloud CA Service (${reason})`
    );
    expect((error as ExternalCaPendingError).timeoutMessage).toBe(
      `Google Cloud CA Service issued certificate '${certificateName}', but Infisical couldn't read it back within 15 minutes (${reason}). Revoke it in Google Cloud CA Service if you won't use it, then request the certificate again.`
    );
    expect(postMock).not.toHaveBeenCalled();
    expect(deps.certificateDAL.create).not.toHaveBeenCalled();
  });

  it("fails, naming the certificate, when reading back an issued certificate fails TLS verification", async () => {
    getMock.mockRejectedValue(networkError("CERT_HAS_EXPIRED"));
    const { fns } = buildFns();

    await expect(order(fns, { resume: { sentToPool: POOL, certificateName } })).rejects.toThrow(
      new BadRequestError({
        message: `Google Cloud CA Service issued certificate '${certificateName}', but Infisical couldn't verify the HTTPS certificate of Google Cloud CA Service (CERT_HAS_EXPIRED) to read it back. Revoke it in Google Cloud CA Service if you won't use it, then request the certificate again.`
      })
    );
  });

  it("fails when Google refuses to read back an issued certificate", async () => {
    getMock.mockRejectedValue(googleError(404, { status: "NOT_FOUND" }));
    const { fns } = buildFns();

    const error = await order(fns, { resume: { sentToPool: POOL, certificateName } }).catch(
      (caught: unknown) => caught
    );

    expect(error).not.toBeInstanceOf(ExternalCaPendingError);
    expect((error as Error).message).toBe(
      `Google Cloud CA Service has no certificate '${certificateName}'. It may have been deleted along with its CA pool.`
    );
  });

  const issuedNote =
    "Google Cloud CA Service already issued this certificate. Revoke it there if you won't use it, then request the certificate again.";
  const READ_BACK_REFUSALS: [string, () => AxiosError, string][] = [
    [
      "denies reading",
      () => googleError(403, { status: "PERMISSION_DENIED", message: "Read access to project my-project was denied" }),
      `Google denied the GCP connection permission to read certificate '${certificateName}': Read access to project my-project was denied. Check that the connection's service account has privateca.certificates.get on the CA pool and that no VPC Service Controls perimeter blocks Infisical. ${issuedNote}`
    ],
    [
      "refuses with a 400",
      () => googleError(400, { status: "INVALID_ARGUMENT", message: "Invalid resource name." }),
      `Google Cloud CA Service refused to read certificate '${certificateName}' (INVALID_ARGUMENT): Invalid resource name. ${issuedNote}`
    ],
    [
      "refuses with a 409",
      () => googleError(409, { status: "FAILED_PRECONDITION", message: "Conflict." }),
      `Google Cloud CA Service refused to read certificate '${certificateName}' (FAILED_PRECONDITION): Conflict. ${issuedNote}`
    ]
  ];

  it.each(READ_BACK_REFUSALS)(
    "says the certificate was issued when Google %s a read back of the certificate a saved name points to",
    async (_label, makeError, message) => {
      getMock.mockRejectedValue(makeError());
      const { fns, deps } = buildFns();

      const error = await order(fns, { resume: { sentToPool: POOL, certificateName } }).catch(
        (caught: unknown) => caught
      );

      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe(message);
      expect(deps.certificateDAL.create).not.toHaveBeenCalled();
    }
  );

  it.each(READ_BACK_REFUSALS)(
    "says the certificate was issued when Google %s a read back after answering ALREADY_EXISTS",
    async (_label, makeError, message) => {
      postMock.mockRejectedValue(
        googleError(409, { status: "ALREADY_EXISTS", message: "Certificate already exists." })
      );
      getMock.mockRejectedValue(makeError());
      const { fns, deps } = buildFns();

      const error = await order(fns).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe(message);
      expect(deps.certificateDAL.create).not.toHaveBeenCalled();
    }
  );

  // Sends the create through a real request client, so axios-retry decides every resend inside the call.
  const answerCreateAttempts = (...answers: Array<(config: InternalAxiosRequestConfig) => AxiosError>) => {
    const client = createRequestClient({}, { retryDelay: () => 0 });
    let attempts = 0;
    postMock.mockImplementation((url, body, config) =>
      client.post(url, body, {
        ...(config as object),
        adapter: async (sentConfig: InternalAxiosRequestConfig) => {
          const answer = answers[Math.min(attempts, answers.length - 1)];
          attempts += 1;
          throw answer(sentConfig);
        }
      })
    );
    return { attempts: () => attempts };
  };

  const answeredWith = (status: number, googleStatus: string) => (config: InternalAxiosRequestConfig) =>
    new AxiosError(`Request failed with status code ${status}`, AxiosError.ERR_BAD_RESPONSE, config, undefined, {
      status,
      statusText: "",
      headers: {},
      config,
      data: { error: { code: status, status: googleStatus } }
    } as AxiosResponse);
  const unavailable = answeredWith(503, "UNAVAILABLE");
  const refused = (config: InternalAxiosRequestConfig) => new AxiosError("connect", "ECONNREFUSED", config);
  const untrusted = (config: InternalAxiosRequestConfig) =>
    new AxiosError("certificate has expired", "CERT_HAS_EXPIRED", config);

  const earlierSendNote = ` An earlier attempt may have issued certificate '${certificateName}'. Revoke it in Google Cloud CA Service if you won't use it.`;
  const FAILURES_AFTER_AN_EARLIER_SEND: [
    string,
    (config: InternalAxiosRequestConfig) => AxiosError,
    string,
    boolean
  ][] = [
    ["never reaches Google", refused, unreachable, true],
    [
      "is turned away with a 429",
      answeredWith(429, "RESOURCE_EXHAUSTED"),
      turnedAway("HTTP 429 RESOURCE_EXHAUSTED"),
      true
    ],
    ["is turned away with ABORTED", answeredWith(409, "ABORTED"), turnedAway("HTTP 409 ABORTED"), true],
    [
      "fails TLS verification",
      untrusted,
      `Infisical couldn't verify the HTTPS certificate of Google Cloud CA Service (CERT_HAS_EXPIRED) when it tried to send the certificate request for CA pool '${POOL}' again.`,
      false
    ],
    [
      "is refused",
      answeredWith(400, "FAILED_PRECONDITION"),
      `Google Cloud CA Service refused to issue a certificate from CA pool '${POOL}' (FAILED_PRECONDITION): Request failed with status code 400.`,
      false
    ],
    [
      "is denied",
      answeredWith(403, "PERMISSION_DENIED"),
      `Google denied the GCP connection permission to issue a certificate from CA pool '${POOL}': Request failed with status code 403. Check that the connection's service account has privateca.certificates.create on the CA pool and that no VPC Service Controls perimeter blocks Infisical.`,
      false
    ],
    [
      "finds no pool",
      answeredWith(404, "NOT_FOUND"),
      `Google Cloud CA Service has no CA pool '${POOL}'. The pool may have been deleted since this certificate authority was saved. Update the certificate authority to use an existing CA pool.`,
      false
    ]
  ];

  it.each(FAILURES_AFTER_AN_EARLIER_SEND)(
    "rechecks original and fails cleanly after a 404 read-back when this run's create %s",
    async (_label, answer, message, retryable) => {
      getMock.mockRejectedValueOnce(googleError(404, { status: "NOT_FOUND" }));
      answerCreateAttempts(answer);
      const { privateKeyPem } = savedKeyPair();
      const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);
      const { fns, deps } = buildFns();

      const error = await order(fns, { resume: { privateKey: privateKeyPem, sentToPool: POOL }, onSubmitted }).catch(
        (caught: unknown) => caught
      );

      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe(
        _label === "fails TLS verification"
          ? "Infisical couldn't verify the HTTPS certificate of Google Cloud CA Service (CERT_HAS_EXPIRED), so the certificate request wasn't sent."
          : message
      );
      expect(error instanceof RetryableCaError).toBe(retryable);
      expect(onSubmitted.mock.calls[0]).toEqual([{ sentToPool: POOL, recheckOriginal: true }]);
      expect(deps.certificateDAL.create).not.toHaveBeenCalled();
    }
  );

  it.each(FAILURES_AFTER_AN_EARLIER_SEND)(
    "names the certificate when the create %s after an unanswered attempt in the same call, and keeps the mark",
    async (_label, answer, message, retryable) => {
      const { attempts } = answerCreateAttempts(unavailable, answer);
      const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);
      const { fns } = buildFns();

      const error = await order(fns, { onSubmitted }).catch((caught: unknown) => caught);

      expect(attempts(), "the request client sent the create again after the 503").toBeGreaterThan(1);
      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe(`${message}${earlierSendNote}`);
      expect(error instanceof RetryableCaError).toBe(retryable);
      expect(onSubmitted.mock.calls.map(([submission]) => submission.sentToPool)).toEqual([POOL]);
    }
  );

  it.each([
    [ENTERPRISE, "never reached Google", refused, unreachable],
    [DEVOPS, "never reached Google", refused, unreachable],
    [
      ENTERPRISE,
      "was turned away with a 429",
      answeredWith(429, "RESOURCE_EXHAUSTED"),
      turnedAway("HTTP 429 RESOURCE_EXHAUSTED")
    ],
    [
      DEVOPS,
      "was turned away with a 429",
      answeredWith(429, "RESOURCE_EXHAUSTED"),
      turnedAway("HTTP 429 RESOURCE_EXHAUSTED")
    ]
  ])(
    "clears the mark on the %s tier when every attempt of the create %s, so the next run asks again",
    async (tier, _label, answer, message) => {
      answerCreateAttempts(answer);
      const { fns } = buildTierFns(tier);
      const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);

      const error = await order(fns, { onSubmitted }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(RetryableCaError);
      expect((error as Error).message, "nothing could have issued, so no certificate is named").toBe(message);
      expect(onSubmitted.mock.calls.map(([submission]) => submission.sentToPool)).toEqual([POOL, undefined]);
      expect(onSubmitted.mock.calls[1][0]).toEqual({});
      expect(onSubmitted.mock.invocationCallOrder[1]).toBeGreaterThan(postMock.mock.invocationCallOrder[0]);
    }
  );

  it("doesn't send a DevOps create again after an unanswered attempt, so a refusal can't replace the warning that it may have issued", async () => {
    const { attempts } = answerCreateAttempts(unavailable, answeredWith(400, "FAILED_PRECONDITION"));
    const { fns } = buildTierFns(DEVOPS);
    const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);

    const error = await order(fns, { onSubmitted }).catch((caught: unknown) => caught);

    expect(attempts()).toBe(1);
    expect(error).toBeInstanceOf(CaOrderOutcomeUnknownError);
    expect((error as Error).message).toBe(devOpsNotConfirmed("HTTP 503 UNAVAILABLE"));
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
      const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);

      const result = await order(fns, { onSubmitted });

      expect(result.serialNumber).toBe("0a1b");
      expect(
        onSubmitted.mock.calls,
        "Google keeps nothing to read back, so the key is saved with a mark that the create is about to be sent"
      ).toEqual([[{ privateKey: result.privateKey, sentToPool: POOL }]]);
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

    it("asks Google for nothing when an earlier run sent the create and never recorded an answer", async () => {
      const { fns, deps } = buildDevOpsFns();
      const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);

      const error = await order(fns, { onSubmitted, resume: { sentToPool: POOL } }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CaOrderOutcomeUnknownError);
      expect((error as Error).message).toBe(
        `An earlier attempt sent the certificate request to Google Cloud CA Service for CA pool '${POOL}' and didn't finish. It may have issued the certificate, but a DevOps tier pool keeps no copy Infisical can read back, so Infisical didn't ask again in case that issued a second one. Request the certificate again if you still need it.`
      );
      expect(postMock).not.toHaveBeenCalled();
      expect(onSubmitted).not.toHaveBeenCalled();
      expect(deps.certificateDAL.create).not.toHaveBeenCalled();
    });

    it("keeps the mark when Google may have issued the certificate", async () => {
      postMock.mockRejectedValue(googleError(503, { status: "UNAVAILABLE" }));
      const { fns } = buildDevOpsFns();
      const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);

      await expect(order(fns, { onSubmitted })).rejects.toBeInstanceOf(CaOrderOutcomeUnknownError);

      expect(onSubmitted.mock.calls.map(([submission]) => submission.sentToPool)).toEqual([POOL]);
    });
  });

  describe("review edge cases", () => {
    const edgeCertName = `${POOL}/certificates/infisical-${REQUEST_SEED}`;

    it("throws RetryableCaError on transient token fetch failure before create and ExternalCaPendingError when resuming", async () => {
      const tokenMock = vi.spyOn(GcpClient.prototype, "getAccessToken");
      tokenMock.mockRejectedValueOnce(
        new GatewayTimeoutError({ message: "GCP STS did not respond within 30 seconds" })
      );
      const { fns } = buildFns();

      await expect(order(fns)).rejects.toBeInstanceOf(RetryableCaError);

      tokenMock.mockRejectedValueOnce(
        new BadRequestError({ message: "GCP's IAM Service Account Credentials API could not complete the request" })
      );
      await expect(order(fns, { resume: { sentToPool: POOL, certificateName: edgeCertName } })).rejects.toBeInstanceOf(
        ExternalCaPendingError
      );

      tokenMock.mockRejectedValueOnce(
        new BadRequestError({ message: "UNAVAILABLE: unable to impersonate: The service is currently unavailable." })
      );
      await expect(order(fns)).rejects.toBeInstanceOf(RetryableCaError);

      tokenMock.mockRejectedValueOnce(new BadRequestError({ message: "GCP denied the connection access" }));
      await expect(order(fns)).rejects.toBeInstanceOf(BadRequestError);
    });

    it("uses probe wording (not 'already issued') when GET-first probe fails transiently", async () => {
      getMock.mockRejectedValueOnce(googleError(503, { status: "UNAVAILABLE" }));
      const { fns } = buildFns();

      const error = await order(fns, { resume: { sentToPool: POOL } }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ExternalCaPendingError);
      expect((error as ExternalCaPendingError).timeoutMessage).toContain(
        `Infisical couldn't check within 15 minutes whether Google Cloud CA Service already issued certificate '${edgeCertName}'`
      );
    });

    it("rejects a read-back certificate that was already revoked in Google", async () => {
      getMock.mockResolvedValueOnce({
        data: {
          name: edgeCertName,
          pemCertificate: "-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----",
          revocationDetails: { revocationState: "REVOKED" }
        }
      });
      const { fns } = buildFns();

      await expect(order(fns, { resume: { sentToPool: POOL, certificateName: edgeCertName } })).rejects.toThrow(
        `Google Cloud CA Service issued '${edgeCertName}', but it was revoked before Infisical saved it. Request the certificate again.`
      );
    });

    it("GETs first on Enterprise resume without certificateName: saves if found, rechecks original on 404 before resending", async () => {
      const { fns } = buildFns();
      const onSubmitted = vi.fn<(submission: TSubmission) => Promise<void>>().mockResolvedValue(undefined);
      const leafKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const privateKey = leafKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const publicKeyBase64 = Buffer.from(
        leafKeys.publicKey.export({ type: "spki", format: "pem" }).toString()
      ).toString("base64");

      // 404 on GET -> calls onSubmitted with recheckOriginal: true, then POSTs
      getMock.mockRejectedValueOnce(googleError(404, { status: "NOT_FOUND" }));
      postMock.mockImplementationOnce(async (_url, body) => ({
        data: await issueFor(body as Parameters<typeof issueFor>[0], edgeCertName)
      }));

      await order(fns, { onSubmitted, resume: { sentToPool: POOL, privateKey } });

      expect(getMock).toHaveBeenCalledWith(`https://privateca.googleapis.com/v1/${edgeCertName}`, expect.anything());
      expect(onSubmitted).toHaveBeenCalledWith(expect.objectContaining({ sentToPool: POOL, recheckOriginal: true }));
      expect(postMock).toHaveBeenCalledTimes(1);

      // Found on GET -> saves without POSTing
      getMock.mockReset();
      postMock.mockReset();
      onSubmitted.mockReset();
      const existingCert = await issueFor({ config: { publicKey: { key: publicKeyBase64 } } }, edgeCertName);
      getMock.mockResolvedValueOnce({ data: existingCert });

      await order(fns, { onSubmitted, resume: { sentToPool: POOL, privateKey } });

      expect(postMock).not.toHaveBeenCalled();
      expect(onSubmitted).toHaveBeenCalledWith({ sentToPool: POOL, certificateName: edgeCertName });
    });

    it("rejects an Enterprise response that omits the certificate name", async () => {
      postMock.mockImplementationOnce(async (_url, body) => {
        const issued = await issueFor(body as Parameters<typeof issueFor>[0], edgeCertName);
        return { data: { ...issued, name: undefined } };
      });
      const { fns } = buildFns();

      await expect(order(fns)).rejects.toThrow(
        `Google Cloud CA Service returned no certificate for CA pool '${POOL}'. Request the certificate again.`
      );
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
