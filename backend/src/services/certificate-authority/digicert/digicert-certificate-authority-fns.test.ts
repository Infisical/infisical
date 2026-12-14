import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, InternalServerError } from "@app/lib/errors";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { CertSubjectAlternativeNameType } from "@app/services/certificate-common/certificate-constants";
import {
  CaOrderOutcomeUnknownError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";
import { CrlReason } from "@app/services/certificate/certificate-types";

import { AcmeDnsProvider } from "../acme/acme-certificate-authority-enums";
import { CaStatus, CaType } from "../certificate-authority-enums";
import { DigiCertCertificateAuthorityFns } from "./digicert-certificate-authority-fns";

const client = {
  placeOrder: vi.fn(),
  getOrder: vi.fn(),
  reissueOrder: vi.fn(),
  downloadCertificatePem: vi.fn(),
  cancelOrderReissue: vi.fn(),
  revokeCertificate: vi.fn(),
  revokeOrder: vi.fn()
};

const digiCertProductList = vi.hoisted(() => ({ isUnavailable: false }));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("./digicert-api-client", () => ({
  createDigiCertApiClient: () => client,
  DIGICERT_BOUNDED_REQUEST_TIMEOUT_MS: 20_000
}));
vi.mock("../dns-providers/dns-txt-records", () => ({
  DNS_TXT_RECORD_PROVIDERS: new Proxy(
    {},
    {
      get: () => ({
        getZone: async (_connection: unknown, id: string) => ({
          id: id.toLowerCase(),
          name: id.toLowerCase().startsWith("zone-b") ? "example.org" : "example.com"
        })
      })
    }
  )
}));
vi.mock("@app/services/app-connection/digicert/digicert-connection-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listDigiCertProducts: async () => {
    if (digiCertProductList.isUnavailable) throw new Error("DigiCert is unavailable");
    return [
      { nameId: "ssl_basic", name: "Basic OV", type: "ssl_certificate" },
      { nameId: "ds_org", name: "Document Signing for Organization", type: "document_signing" }
    ];
  }
}));
vi.mock("./digicert-certificate-authority-shared", () => ({
  castDbEntryToDigiCertCertificateAuthority: (row?: { cast?: unknown }) =>
    row?.cast ?? {
      id: "ca-1",
      status: CaStatus.ACTIVE,
      configuration: {
        appConnectionId: "connection-1",
        organizationId: 777,
        productNameId: "ssl_basic",
        dnsZones: [
          { provider: "cloudflare", appConnectionId: "cf-connection", hostedZoneId: "zone-a", zoneName: "example.com" }
        ]
      }
    },
  getDigiCertClientCredentials: vi.fn().mockResolvedValue({ apiKey: "key", baseUrl: "https://digicert.example" }),
  extractLeafAndChain: (pem: string) => ({ leaf: pem, chain: "" })
}));
const createCertificate = async (name: string) => {
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = (await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
  return x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "0a1b",
    name,
    notBefore: new Date(Date.now() - 86_400_000),
    notAfter: new Date(Date.now() + 86_400_000),
    signingAlgorithm: algorithm,
    keys
  });
};

let digicertCertificate: x509.X509Certificate;
let forgedCertificate: x509.X509Certificate;

beforeAll(async () => {
  x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  digicertCertificate = await createCertificate("CN=example.com");
  forgedCertificate = await createCertificate("CN=example.com");
});

const CA_ID = "ca-1";
const ORDER_ID = 7001;
const CURRENT_CERTIFICATE_ID = 50001;
const ORIGINAL_CERTIFICATE_ID = "00000000-0000-4000-8000-000000000001";
const CSR = "-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----";

const buildFns = (storedCertificateId: number, storedCertificate = digicertCertificate, caCast?: unknown) => {
  const certificateDAL = {
    findById: vi.fn().mockResolvedValue({
      id: ORIGINAL_CERTIFICATE_ID,
      projectId: "project-1",
      serialNumber: "0a1b",
      externalMetadata: { type: CaType.DIGICERT, orderId: ORDER_ID, certificateId: storedCertificateId }
    }),
    findOneLiveFirst: vi.fn().mockResolvedValue({
      id: ORIGINAL_CERTIFICATE_ID,
      serialNumber: "0a1b",
      externalMetadata: { type: CaType.DIGICERT, orderId: ORDER_ID, certificateId: storedCertificateId }
    }),
    updateById: vi.fn()
  };
  const certificateAuthorityDAL = {
    findByIdWithAssociatedCa: vi
      .fn()
      .mockResolvedValue({ id: CA_ID, externalCa: { type: CaType.DIGICERT }, ...(caCast ? { cast: caCast } : {}) })
  };
  return DigiCertCertificateAuthorityFns({
    certificateDAL,
    certificateAuthorityDAL,
    certificateBodyDAL: {
      findOne: vi.fn().mockResolvedValue({ encryptedCertificate: Buffer.from(storedCertificate.rawData) })
    },
    kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
    kmsKeyService: {
      decryptWithKmsKey: vi.fn().mockResolvedValue(({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob)
    }
  } as unknown as Parameters<typeof DigiCertCertificateAuthorityFns>[0]);
};

const DNS_ALT_NAMES = [
  { type: CertSubjectAlternativeNameType.DNS_NAME, value: "example.com" },
  { type: CertSubjectAlternativeNameType.DNS_NAME, value: "www.example.com" }
];

const reissue = (fns: ReturnType<typeof buildFns>) =>
  fns.reissueCertificate({
    caId: CA_ID,
    orderId: ORDER_ID,
    originalCertificateId: ORIGINAL_CERTIFICATE_ID,
    commonName: "example.com",
    altNames: DNS_ALT_NAMES,
    csr: CSR,
    ttl: "90d"
  });

describe("DigiCert orderCertificate for a renewal", () => {
  const NEW_ORDER_ID = 7002;
  const order = (fns: ReturnType<typeof buildFns>) =>
    fns.orderCertificate({ caId: CA_ID, commonName: "example.com", csr: CSR, ttl: "90d", renewalOfOrderId: ORDER_ID });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("links the new order to the order it renews", async () => {
    client.placeOrder.mockResolvedValue({ id: NEW_ORDER_ID });

    const result = await order(buildFns(CURRENT_CERTIFICATE_ID));

    expect(client.placeOrder).toHaveBeenCalledTimes(1);
    expect(client.placeOrder).toHaveBeenCalledWith(
      "ssl_basic",
      expect.objectContaining({ renewal_of_order_id: ORDER_ID })
    );
    expect(result.orderId).toBe(NEW_ORDER_ID);
  });

  test.each(["order_renewed_already", "order_not_eligible_for_renewal"])(
    "places a fresh order when DigiCert refuses the renewal link with %s",
    async (code) => {
      client.placeOrder
        .mockRejectedValueOnce(new Error(`DigiCert refused the order. (${code})`))
        .mockResolvedValueOnce({ id: NEW_ORDER_ID });

      const result = await order(buildFns(CURRENT_CERTIFICATE_ID));

      expect(client.placeOrder).toHaveBeenCalledTimes(2);
      expect(client.placeOrder).toHaveBeenLastCalledWith(
        "ssl_basic",
        expect.not.objectContaining({ renewal_of_order_id: expect.anything() as number })
      );
      expect(result.orderId).toBe(NEW_ORDER_ID);
    }
  );

  test("retries on a later run when DigiCert rate limits the order, since nothing was placed", async () => {
    client.placeOrder.mockRejectedValue(
      Object.assign(new InternalServerError({ message: "DigiCert place order failed (status 429)" }), { status: 429 })
    );

    await expect(order(buildFns(CURRENT_CERTIFICATE_ID))).rejects.toBeInstanceOf(RetryableCaError);
  });

  test("reports an order DigiCert answered with a server error as possibly placed", async () => {
    client.placeOrder.mockRejectedValue(
      Object.assign(new InternalServerError({ message: "DigiCert place order failed (status 503)" }), { status: 503 })
    );

    await expect(order(buildFns(CURRENT_CERTIFICATE_ID))).rejects.toBeInstanceOf(CaOrderOutcomeUnknownError);
  });

  test("fails with a TLS trust error, not as possibly placed, when DigiCert's certificate can't be verified", async () => {
    client.placeOrder.mockRejectedValue(
      Object.assign(new InternalServerError({ message: "DigiCert place order failed (no response)" }), {
        code: "CERT_HAS_EXPIRED"
      })
    );

    const error = await order(buildFns(CURRENT_CERTIFICATE_ID)).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error).not.toBeInstanceOf(CaOrderOutcomeUnknownError);
    expect((error as Error).message).toContain("DigiCert CertCentral (CERT_HAS_EXPIRED)");
    expect((error as Error).message).not.toContain("App Connection");
  });

  test("doesn't retry an order DigiCert refuses for another reason", async () => {
    client.placeOrder.mockRejectedValue(new Error("The organization isn't validated. (organization_not_validated)"));

    await expect(order(buildFns(CURRENT_CERTIFICATE_ID))).rejects.toThrow("organization_not_validated");
    expect(client.placeOrder).toHaveBeenCalledTimes(1);
  });
});

describe("DigiCert reissueCertificate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client.getOrder.mockResolvedValue({
      id: ORDER_ID,
      status: "issued",
      certificate: { id: CURRENT_CERTIFICATE_ID },
      organization: { id: 777 },
      product: { name_id: "ssl_basic" }
    });
    client.reissueOrder.mockResolvedValue({ id: ORDER_ID });
    client.downloadCertificatePem.mockResolvedValue(digicertCertificate.toString("pem"));
  });

  test("reissues the original certificate's order with its validity", async () => {
    await reissue(buildFns(CURRENT_CERTIFICATE_ID));

    expect(client.reissueOrder).toHaveBeenCalledWith(
      ORDER_ID,
      expect.objectContaining({
        certificate: expect.objectContaining({
          common_name: "example.com",
          dns_names: ["www.example.com"],
          cert_validity: { days: 90 }
        }) as object
      })
    );
  });

  test("validates domains before handing off the reissue and submitting it", async () => {
    const calls: string[] = [];
    client.reissueOrder.mockImplementation(async () => {
      calls.push("reissueOrder");
      return { id: ORDER_ID };
    });
    await buildFns(CURRENT_CERTIFICATE_ID).reissueCertificate({
      caId: CA_ID,
      orderId: ORDER_ID,
      originalCertificateId: ORIGINAL_CERTIFICATE_ID,
      commonName: "example.com",
      altNames: DNS_ALT_NAMES,
      csr: CSR,
      ttl: "90d",
      onBeforeOrder: async ({ dnsNames }) => {
        calls.push(`onBeforeOrder:${dnsNames.join(",")}`);
      },
      onBeforeSubmit: async () => {
        calls.push("onBeforeSubmit");
      }
    });
    expect(calls).toEqual(["onBeforeOrder:example.com,www.example.com", "onBeforeSubmit", "reissueOrder"]);
  });

  test("reissues without validating or re-reading the order when the CA links no DNS zones", async () => {
    const onBeforeOrder = vi.fn();
    const caWithoutZones = {
      id: CA_ID,
      status: CaStatus.ACTIVE,
      configuration: { appConnectionId: "connection-1", organizationId: 777, productNameId: "ssl_basic" }
    };
    await buildFns(CURRENT_CERTIFICATE_ID, undefined, caWithoutZones).reissueCertificate({
      caId: CA_ID,
      orderId: ORDER_ID,
      originalCertificateId: ORIGINAL_CERTIFICATE_ID,
      commonName: "example.com",
      csr: CSR,
      ttl: "90d",
      onBeforeOrder
    });
    expect(onBeforeOrder).not.toHaveBeenCalled();
    expect(client.getOrder).toHaveBeenCalledTimes(1);
    expect(client.reissueOrder).toHaveBeenCalled();
  });

  test("refuses to reissue when the order's certificate changed during domain validation", async () => {
    const onBeforeSubmit = vi.fn();
    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).reissueCertificate({
        caId: CA_ID,
        orderId: ORDER_ID,
        originalCertificateId: ORIGINAL_CERTIFICATE_ID,
        commonName: "example.com",
        csr: CSR,
        ttl: "90d",
        onBeforeOrder: async () => {
          client.getOrder.mockResolvedValue({
            id: ORDER_ID,
            status: "issued",
            certificate: { id: CURRENT_CERTIFICATE_ID + 1 },
            organization: { id: 777 },
            product: { name_id: "ssl_basic" }
          });
        },
        onBeforeSubmit
      })
    ).rejects.toThrow(`DigiCert order ${ORDER_ID} changed while its domains were being validated`);
    expect(onBeforeSubmit).not.toHaveBeenCalled();
    expect(client.reissueOrder).not.toHaveBeenCalled();
  });

  test("refuses to reissue a certificate that is no longer the order's current certificate", async () => {
    await expect(reissue(buildFns(CURRENT_CERTIFICATE_ID - 1))).rejects.toThrow(
      `This certificate is no longer the current one on DigiCert order ${ORDER_ID}`
    );
    expect(client.reissueOrder).not.toHaveBeenCalled();
  });

  test("refuses a stored certificate that only shares its serial with DigiCert's certificate", async () => {
    await expect(reissue(buildFns(CURRENT_CERTIFICATE_ID, forgedCertificate))).rejects.toThrow(
      `This certificate doesn't match the one DigiCert issued on order ${ORDER_ID}`
    );
    expect(client.reissueOrder).not.toHaveBeenCalled();
  });
});

const ORDER_METADATA = {
  orderId: ORDER_ID,
  productNameId: "ssl_basic",
  organizationId: 777,
  orderPlacedAt: "2026-11-01T00:00:00.000Z"
};

describe("DigiCert orderCertificate", () => {
  test("validates domains before placing the order", async () => {
    const calls: string[] = [];
    client.placeOrder.mockImplementation(async () => {
      calls.push("placeOrder");
      return { id: ORDER_ID };
    });
    await buildFns(CURRENT_CERTIFICATE_ID).orderCertificate({
      caId: CA_ID,
      commonName: "example.com",
      altNames: DNS_ALT_NAMES,
      csr: CSR,
      ttl: "90d",
      onBeforeOrder: async ({ dnsNames }) => {
        calls.push(`onBeforeOrder:${dnsNames.join(",")}`);
      }
    });
    expect(calls).toEqual(["onBeforeOrder:example.com,www.example.com", "placeOrder"]);
  });

  test("names DNS and IP SANs in dns_names and takes a missing common name from the first DNS SAN", async () => {
    client.placeOrder.mockResolvedValue({ id: ORDER_ID });
    await buildFns(CURRENT_CERTIFICATE_ID).orderCertificate({
      caId: CA_ID,
      commonName: "",
      altNames: [
        { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "10.0.0.1" },
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "example.com" },
        { type: CertSubjectAlternativeNameType.EMAIL, value: "ops@example.com" },
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "www.example.com" }
      ],
      csr: CSR,
      ttl: "90d"
    });

    expect(client.placeOrder).toHaveBeenCalledWith(
      "ssl_basic",
      expect.objectContaining({
        certificate: expect.objectContaining({
          common_name: "example.com",
          dns_names: ["10.0.0.1", "www.example.com"]
        }) as object
      })
    );
  });
});

describe("DigiCert cancelPendingRequest", () => {
  const reissueMetadata = JSON.stringify({
    digicert: { ...ORDER_METADATA, previousCertificateId: CURRENT_CERTIFICATE_ID }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    client.cancelOrderReissue.mockResolvedValue(undefined);
    client.getOrder.mockResolvedValue({
      id: ORDER_ID,
      status: "reissue_pending",
      certificate: { id: CURRENT_CERTIFICATE_ID },
      organization: { id: 777 },
      product: { name_id: "ssl_basic" }
    });
  });

  test("cancels the reissue on DigiCert for a reissue request", async () => {
    const metadata = JSON.stringify({ digicert: { ...ORDER_METADATA, previousCertificateId: CURRENT_CERTIFICATE_ID } });

    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).cancelPendingRequest({ caId: CA_ID, metadata })
    ).resolves.toBeUndefined();
    expect(client.cancelOrderReissue).toHaveBeenCalledWith(ORDER_ID, expect.any(String));
  });

  test("does nothing for a new order", async () => {
    const metadata = JSON.stringify({ digicert: ORDER_METADATA });

    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).cancelPendingRequest({ caId: CA_ID, metadata })
    ).resolves.toBeUndefined();
    expect(client.cancelOrderReissue).not.toHaveBeenCalled();
  });

  test("does nothing when the metadata is missing or not JSON", async () => {
    const fns = buildFns(CURRENT_CERTIFICATE_ID);

    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata: null })).resolves.toBeUndefined();
    await expect(fns.cancelPendingRequest({ caId: CA_ID, metadata: "not json" })).resolves.toBeUndefined();
    expect(client.cancelOrderReissue).not.toHaveBeenCalled();
  });

  test("refuses when DigiCert does not confirm the cancellation", async () => {
    client.cancelOrderReissue.mockRejectedValue(new Error("no response"));
    const metadata = JSON.stringify({ digicert: { ...ORDER_METADATA, previousCertificateId: CURRENT_CERTIFICATE_ID } });

    await expect(buildFns(CURRENT_CERTIFICATE_ID).cancelPendingRequest({ caId: CA_ID, metadata })).rejects.toThrow(
      `DigiCert didn't cancel the reissue on order ${ORDER_ID}`
    );
  });

  test("refuses when DigiCert already issued the reissue", async () => {
    client.getOrder.mockResolvedValue({
      id: ORDER_ID,
      status: "issued",
      certificate: { id: CURRENT_CERTIFICATE_ID + 1 },
      organization: { id: 777 },
      product: { name_id: "ssl_basic" }
    });

    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).cancelPendingRequest({ caId: CA_ID, metadata: reissueMetadata })
    ).rejects.toThrow(`DigiCert already issued the reissue on order ${ORDER_ID}`);
    expect(client.cancelOrderReissue).not.toHaveBeenCalled();
  });

  test("refuses when DigiCert can't be reached", async () => {
    client.getOrder.mockRejectedValue(new Error("no response"));

    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).cancelPendingRequest({ caId: CA_ID, metadata: reissueMetadata })
    ).rejects.toThrow("so the request is still open");
    expect(client.cancelOrderReissue).not.toHaveBeenCalled();
  });

  test("cancels using the organization and product saved with the request, not the CA's current ones", async () => {
    client.getOrder.mockResolvedValue({
      id: ORDER_ID,
      status: "reissue_pending",
      certificate: { id: CURRENT_CERTIFICATE_ID },
      organization: { id: 888 },
      product: { name_id: "ssl_basic" }
    });
    const metadata = JSON.stringify({
      digicert: { ...ORDER_METADATA, organizationId: 888, previousCertificateId: CURRENT_CERTIFICATE_ID }
    });

    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).cancelPendingRequest({ caId: CA_ID, metadata })
    ).resolves.toBeUndefined();
    expect(client.cancelOrderReissue).toHaveBeenCalledWith(ORDER_ID, expect.any(String));
  });
});

describe("DigiCert revokeCertificate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client.revokeCertificate.mockResolvedValue({ id: 9001, status: "pending" });
  });

  it("sends a plain revoke without skipping approval and succeeds while the request waits", async () => {
    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).revokeCertificate({
        caId: CA_ID,
        serialNumber: "0a1b",
        reason: CrlReason.SUPERSEDED
      })
    ).resolves.toEqual({ alreadyRevoked: false });
    expect(client.revokeCertificate).toHaveBeenCalledWith(CURRENT_CERTIFICATE_ID, expect.any(String), {
      skipApproval: false
    });
  });

  it("skips approval and returns the pending request id only when the caller allows a pending approval", async () => {
    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).revokeCertificate({
        caId: CA_ID,
        serialNumber: "0a1b",
        reason: CrlReason.SUPERSEDED,
        allowPendingApproval: true
      })
    ).resolves.toEqual({ requestId: 9001, alreadyRevoked: false });
    expect(client.revokeCertificate).toHaveBeenCalledWith(CURRENT_CERTIFICATE_ID, expect.any(String), {
      skipApproval: true
    });
  });

  it("reports a certificate DigiCert had already revoked, so the revocation isn't credited to the requester", async () => {
    client.revokeCertificate.mockRejectedValue(new Error("DigiCert API error: already_revoked"));

    await expect(
      buildFns(CURRENT_CERTIFICATE_ID).revokeCertificate({
        caId: CA_ID,
        serialNumber: "0a1b",
        reason: CrlReason.SUPERSEDED
      })
    ).resolves.toEqual({ alreadyRevoked: true });
  });
});

const TEST_ACTOR = {
  type: ActorType.USER,
  id: "user-1",
  authMethod: AuthMethod.EMAIL,
  orgId: "org-1",
  rootOrgId: "org-1",
  parentOrgId: "org-1",
  principal: { type: ActorType.USER, id: "user-1", authMethod: AuthMethod.EMAIL },
  org: { id: "org-1", rootOrgId: "org-1", parentOrgId: "org-1" }
} as unknown as TActorContext;

describe("DigiCert createCertificateAuthority", () => {
  test("rejects a DNS zone whose connection is not the app its provider needs", async () => {
    const appConnectionDAL = {
      findById: vi.fn(async (id: string) => ({
        id,
        app: id === "digicert-connection" ? AppConnection.DigiCert : AppConnection.AWS
      }))
    };
    const certificateAuthorityDAL = { transaction: vi.fn() };
    const fns = DigiCertCertificateAuthorityFns({
      appConnectionDAL,
      certificateAuthorityDAL,
      appConnectionService: {
        validateAppConnectionUsageById: vi.fn(
          async (app: AppConnection, { connectionId }: { connectionId: string }) => {
            if (connectionId === "aws-connection" && app !== AppConnection.AWS) {
              throw new BadRequestError({ message: "AWS Connection cannot be used to connect to Cloudflare" });
            }
            return { id: connectionId };
          }
        )
      }
    } as unknown as Parameters<typeof DigiCertCertificateAuthorityFns>[0]);

    await expect(
      fns.createCertificateAuthority({
        name: "digicert-ca",
        projectId: "project-1",
        status: CaStatus.ACTIVE,
        actor: TEST_ACTOR,
        configuration: {
          appConnectionId: "digicert-connection",
          organizationId: 777,
          productNameId: "ssl_basic",
          dnsZones: [
            { provider: AcmeDnsProvider.Cloudflare, appConnectionId: "aws-connection", hostedZoneId: "zone-1" }
          ]
        }
      })
    ).rejects.toThrow(BadRequestError);
    expect(certificateAuthorityDAL.transaction).not.toHaveBeenCalled();
  });
});

describe("DigiCert CA DNS zones", () => {
  const actor = TEST_ACTOR;
  const storedZone = {
    provider: AcmeDnsProvider.Cloudflare,
    appConnectionId: "cf-connection",
    hostedZoneId: "zone-a",
    zoneName: "example.com"
  };

  let storedDnsZonesInTx: unknown[] = [];
  let lockedConnectionIds: string[] = [];
  let connectionRowsLockedForShare = false;
  let deletedConnectionIds = new Set<string>();
  let lockedRowCaId: string | undefined;
  let replicaMissingConnectionIds = new Set<string>();
  let lockedAccountInTx = { appConnectionId: "digicert-connection", organizationId: 777 };

  const validateAppConnectionUsageById = vi.fn();

  const buildZoneFns = () => {
    const externalCertificateAuthorityDAL = {
      create: vi.fn(),
      update: vi.fn(),
      findExternalCaConfigurationForUpdate: vi.fn(async (caId: string) => {
        lockedRowCaId = caId;
        return { ...lockedAccountInTx, dnsZones: storedDnsZonesInTx };
      })
    };
    const stored = {
      cast: {
        id: CA_ID,
        projectId: "project-1",
        status: CaStatus.ACTIVE,
        configuration: {
          appConnectionId: "digicert-connection",
          organizationId: 777,
          productNameId: "ssl_basic",
          dnsZones: [storedZone]
        }
      },
      externalCa: { id: "external-1" }
    };
    const certificateAuthorityDAL = {
      findByIdWithAssociatedCa: vi.fn(async () => stored),
      create: vi.fn(async () => ({ id: CA_ID })),
      updateById: vi.fn(),
      transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback({}))
    };
    const fns = DigiCertCertificateAuthorityFns({
      appConnectionDAL: {
        findById: vi.fn(async (id: string, tx?: unknown) =>
          !tx && replicaMissingConnectionIds.has(id)
            ? undefined
            : {
                id: id.toLowerCase(),
                app: id.toLowerCase().startsWith("digicert") ? AppConnection.DigiCert : AppConnection.Cloudflare
              }
        ),
        findExistingIdsForKeyShare: vi.fn(async (ids: string[]) => {
          lockedConnectionIds = ids;
          connectionRowsLockedForShare = true;
          return ids.filter((id) => !deletedConnectionIds.has(id));
        })
      },
      certificateAuthorityDAL,
      externalCertificateAuthorityDAL,
      appConnectionService: { validateAppConnectionUsageById }
    } as unknown as Parameters<typeof DigiCertCertificateAuthorityFns>[0]);
    const storedDnsZones = () =>
      (externalCertificateAuthorityDAL.update.mock.calls[0][1] as { configuration: { dnsZones?: unknown } })
        .configuration.dnsZones;
    return { fns, storedDnsZones, externalCertificateAuthorityDAL, certificateAuthorityDAL };
  };

  const update = (fns: ReturnType<typeof buildZoneFns>["fns"], configuration: Record<string, unknown>) =>
    fns.updateCertificateAuthority({
      id: CA_ID,
      actor,
      configuration: {
        appConnectionId: "digicert-connection",
        organizationId: 777,
        productNameId: "ssl_basic",
        ...configuration
      }
    } as Parameters<typeof fns.updateCertificateAuthority>[0]);

  beforeEach(() => {
    vi.clearAllMocks();
    storedDnsZonesInTx = [storedZone];
    lockedRowCaId = undefined;
    replicaMissingConnectionIds = new Set();
    lockedAccountInTx = { appConnectionId: "digicert-connection", organizationId: 777 };
    lockedConnectionIds = [];
    connectionRowsLockedForShare = false;
    deletedConnectionIds = new Set();
    validateAppConnectionUsageById.mockReset();
    validateAppConnectionUsageById.mockImplementation(
      async (_app: string, { connectionId }: { connectionId: string }) => ({
        id: connectionId.toLowerCase()
      })
    );
  });

  test("checks the actor can still use each kept zone's DNS connection when the DigiCert account changes", async () => {
    validateAppConnectionUsageById.mockImplementation(
      async (_app: string, { connectionId }: { connectionId: string }) => {
        if (connectionId === "cf-connection") throw new ForbiddenRequestError({ message: "no access" });
        return {};
      }
    );
    const { fns, externalCertificateAuthorityDAL } = buildZoneFns();

    await expect(update(fns, { organizationId: 888 })).rejects.toThrow("no access");
    await expect(update(fns, { appConnectionId: "digicert-connection-2" })).rejects.toThrow("no access");
    expect(externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
  });

  test("keeps the zones committed at write time when the DigiCert account changes", async () => {
    storedDnsZonesInTx = [];
    const { fns, storedDnsZones } = buildZoneFns();
    await update(fns, { organizationId: 888 });
    expect(validateAppConnectionUsageById).toHaveBeenCalledWith(
      AppConnection.Cloudflare,
      { connectionId: "cf-connection", projectId: "project-1" },
      actor
    );
    expect(storedDnsZones()).toEqual([]);
  });

  test("refuses the account change when a zone the actor wasn't checked against was linked during the save", async () => {
    storedDnsZonesInTx = [storedZone, { ...storedZone, appConnectionId: "other-connection", zoneName: "example.org" }];
    const { fns, externalCertificateAuthorityDAL } = buildZoneFns();
    await expect(update(fns, { organizationId: 888 })).rejects.toThrow(
      "The DNS zones on this certificate authority changed while it was being saved"
    );
    expect(externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
  });

  test("refuses the account change when zones appear during the save of a CA that had none", async () => {
    storedDnsZonesInTx = [storedZone];
    const { fns, externalCertificateAuthorityDAL, certificateAuthorityDAL } = buildZoneFns();
    certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValueOnce({
      cast: {
        id: CA_ID,
        projectId: "project-1",
        status: CaStatus.ACTIVE,
        configuration: { appConnectionId: "digicert-connection", organizationId: 777, productNameId: "ssl_basic" }
      },
      externalCa: { id: "external-1" }
    } as never);
    await expect(update(fns, { organizationId: 888 })).rejects.toThrow(
      "The DNS zones on this certificate authority changed while it was being saved"
    );
    expect(externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
  });

  test("refuses a save that would move zones another save just linked under a different account", async () => {
    lockedAccountInTx = { appConnectionId: "digicert-connection-2", organizationId: 888 };
    storedDnsZonesInTx = [{ ...storedZone, appConnectionId: "other-connection" }];
    const { fns, externalCertificateAuthorityDAL } = buildZoneFns();
    await expect(update(fns, {})).rejects.toThrow(
      "The DNS zones on this certificate authority changed while it was being saved"
    );
    expect(externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
  });

  test("checks a kept zone's connection even when the replica can't see it", async () => {
    replicaMissingConnectionIds = new Set(["cf-connection"]);
    validateAppConnectionUsageById.mockImplementation(
      async (_app: string, { connectionId }: { connectionId: string }) => {
        if (connectionId === "cf-connection") throw new ForbiddenRequestError({ message: "no access" });
        return { id: connectionId };
      }
    );
    const { fns } = buildZoneFns();
    await expect(update(fns, { organizationId: 888 })).rejects.toThrow("no access");
  });

  test("refuses zones that appear during the save of a CA whose product wasn't checked", async () => {
    storedDnsZonesInTx = [storedZone];
    const { fns, externalCertificateAuthorityDAL, certificateAuthorityDAL } = buildZoneFns();
    certificateAuthorityDAL.findByIdWithAssociatedCa.mockResolvedValueOnce({
      cast: {
        id: CA_ID,
        projectId: "project-1",
        status: CaStatus.ACTIVE,
        configuration: { appConnectionId: "digicert-connection", organizationId: 777, productNameId: "ssl_basic" }
      },
      externalCa: { id: "external-1" }
    } as never);
    await expect(update(fns, { productNameId: "ds_org" })).rejects.toThrow(
      "The DNS zones on this certificate authority changed while it was being saved"
    );
    expect(externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
  });

  test("doesn't treat a differently cased DigiCert connection ID as an account switch", async () => {
    validateAppConnectionUsageById.mockImplementation(
      async (_app: string, { connectionId }: { connectionId: string }) => {
        if (connectionId === "cf-connection") throw new ForbiddenRequestError({ message: "no access" });
        return { id: connectionId.toLowerCase() };
      }
    );
    const { fns, storedDnsZones } = buildZoneFns();
    await update(fns, { appConnectionId: "DIGICERT-CONNECTION" });
    expect(storedDnsZones()).toEqual([storedZone]);
  });

  test("keeps the linked zones without checking their DNS connections when the DigiCert account stays the same", async () => {
    validateAppConnectionUsageById.mockImplementation(
      async (_app: string, { connectionId }: { connectionId: string }) => {
        if (connectionId === "cf-connection") throw new ForbiddenRequestError({ message: "no access" });
        return {};
      }
    );
    const { fns, storedDnsZones } = buildZoneFns();

    await update(fns, {});
    expect(storedDnsZones()).toEqual([storedZone]);
  });

  test("keeps the linked zones when an update leaves dnsZones out", async () => {
    const { fns, storedDnsZones } = buildZoneFns();
    await update(fns, {});
    expect(storedDnsZones()).toEqual([storedZone]);
  });

  test("keeps the zones committed at write time, not the ones read before it, when dnsZones is left out", async () => {
    storedDnsZonesInTx = [];
    const { fns, storedDnsZones } = buildZoneFns();
    await update(fns, {});
    expect(storedDnsZones()).toEqual([]);
    expect(lockedRowCaId).toBe(CA_ID);
  });

  test("drops the linked zones when an update switches the CA to code signing", async () => {
    const { fns, storedDnsZones } = buildZoneFns();
    await update(fns, { productNameId: "code_signing", purpose: "code_signing" });
    expect(storedDnsZones()).toBeUndefined();
  });

  test("unlinks every zone when an update sends an empty list", async () => {
    const { fns, storedDnsZones } = buildZoneFns();
    await update(fns, { dnsZones: [] });
    expect(storedDnsZones()).toEqual([]);
  });

  test("stores the provider's zone ID and the connection's own ID, not the spelling sent", async () => {
    const { fns, storedDnsZones } = buildZoneFns();
    await update(fns, {
      dnsZones: [{ provider: AcmeDnsProvider.Cloudflare, appConnectionId: "CF-CONNECTION", hostedZoneId: "ZONE-A" }]
    });
    expect(storedDnsZones()).toEqual([storedZone]);
  });

  test("locks the linked zones' connections in the write transaction so a delete can't slip in", async () => {
    const { fns, storedDnsZones } = buildZoneFns();
    await update(fns, {
      dnsZones: [{ provider: AcmeDnsProvider.Cloudflare, appConnectionId: "cf-connection", hostedZoneId: "zone-a" }]
    });
    expect(lockedConnectionIds).toEqual(["cf-connection"]);
    expect(connectionRowsLockedForShare).toBe(true);
    expect(storedDnsZones()).toEqual([storedZone]);
  });

  test("refuses to link a zone whose connection was deleted while the CA was being saved", async () => {
    deletedConnectionIds = new Set(["cf-connection"]);
    const { fns, externalCertificateAuthorityDAL } = buildZoneFns();
    await expect(
      update(fns, {
        dnsZones: [{ provider: AcmeDnsProvider.Cloudflare, appConnectionId: "cf-connection", hostedZoneId: "zone-a" }]
      })
    ).rejects.toThrow(
      "App connection with ID 'cf-connection' was deleted while the certificate authority was being saved"
    );
    expect(externalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
  });

  test("rejects two entries that resolve to the same zone", async () => {
    const { fns } = buildZoneFns();
    await expect(
      update(fns, {
        dnsZones: [
          { provider: AcmeDnsProvider.Cloudflare, appConnectionId: "cf-connection", hostedZoneId: "zone-a" },
          { provider: AcmeDnsProvider.Cloudflare, appConnectionId: "cf-connection", hostedZoneId: "ZONE-A" }
        ]
      })
    ).rejects.toThrow("DNS zone 'example.com' is linked more than once");
  });

  test("rejects DNS zones on a CA whose product isn't a TLS product", async () => {
    const { fns } = buildZoneFns();
    await expect(
      update(fns, {
        productNameId: "ds_org",
        dnsZones: [{ provider: AcmeDnsProvider.Cloudflare, appConnectionId: "cf-connection", hostedZoneId: "zone-a" }]
      })
    ).rejects.toThrow("product 'ds_org' isn't a TLS product");
  });

  test("saves the linked zones when DigiCert's product list can't be reached", async () => {
    digiCertProductList.isUnavailable = true;
    try {
      const { fns, storedDnsZones } = buildZoneFns();
      await update(fns, { name: "renamed-during-outage" });
      expect(storedDnsZones()).toEqual([storedZone]);
    } finally {
      digiCertProductList.isUnavailable = false;
    }
  });

  test("rejects switching a CA with linked zones to a product that isn't a TLS product", async () => {
    const { fns } = buildZoneFns();
    await expect(update(fns, { productNameId: "ds_org" })).rejects.toThrow("product 'ds_org' isn't a TLS product");
  });

  test("rejects DNS zones on a code-signing CA", async () => {
    const { fns } = buildZoneFns();
    await expect(
      update(fns, {
        productNameId: "code_signing",
        purpose: "code_signing",
        dnsZones: [{ provider: AcmeDnsProvider.Cloudflare, appConnectionId: "cf-connection", hostedZoneId: "zone-a" }]
      })
    ).rejects.toThrow(BadRequestError);
  });
});

describe("DigiCert fetchAndAttachIssuedCertificate renewal carryover", () => {
  const TX = { tx: true };
  const PRIMARY_NODE = { primary: true };

  const buildAttachFns = (
    certsById: Record<string, Record<string, unknown>>,
    options?: {
      syncIds?: string[];
      appPkiSyncs?: Array<{ id: string; applicationId: string | null; filters?: Record<string, unknown> | null }>;
      pkiSyncs?: Array<{ id: string; applicationId: string | null; filters?: Record<string, unknown> | null }>;
      matchedFiltersBySync?: (filters: Record<string, unknown> | null | undefined) => boolean;
    }
  ) => {
    const metadataRows: Array<{
      key: string;
      value: string;
      orgId: string;
      certificateId?: string;
      certificateRequestId?: string;
    }> = [];
    const syncIds = options?.syncIds ?? ["sync-1"];
    const pkiSyncs = options?.pkiSyncs ?? [{ id: "sync-1", applicationId: null, filters: null }];
    const lockRelease = vi.fn().mockResolvedValue(undefined);
    const keyStore = {
      acquireLock: vi.fn().mockResolvedValue({ release: lockRelease })
    };
    const certificateDAL = {
      transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(TX)),
      create: vi.fn().mockResolvedValue({ id: "cert-new" }),
      findById: vi.fn(async (id: string) => certsById[id]),
      findByIdForUpdate: vi.fn(async (id: string) => certsById[id]),
      findCertificatesMatchingSyncFilters: vi.fn(async (filters: Record<string, unknown> | null | undefined) => {
        const matched = options?.matchedFiltersBySync ? options.matchedFiltersBySync(filters) : true;
        return matched ? [{ id: "cert-new" }] : [];
      }),
      updateById: vi.fn()
    };
    const certificateBodyDAL = { create: vi.fn() };
    const certificateSecretDAL = { create: vi.fn() };
    const certificateSyncDAL = {
      findPkiSyncIdsByCertificateId: vi.fn().mockResolvedValue(syncIds),
      findByPkiSyncAndCertificate: vi
        .fn()
        .mockResolvedValue({ externalIdentifier: "ext-1", syncMetadata: { isDefault: true } }),
      addCertificates: vi.fn().mockResolvedValue([]),
      updateSyncMetadata: vi.fn().mockResolvedValue(undefined),
      clearSyncMetadataFlag: vi.fn().mockResolvedValue(undefined)
    };
    const pkiSyncDAL = {
      primaryNode: vi.fn().mockReturnValue(PRIMARY_NODE),
      find: vi.fn(async (filter: { applicationId?: string; $in?: { id: string[] } }) => {
        if (filter.applicationId) {
          const source = options?.appPkiSyncs ?? pkiSyncs;
          return source.filter(
            (sync) => sync.applicationId === filter.applicationId && (!filter.$in || filter.$in.id.includes(sync.id))
          );
        }
        return pkiSyncs;
      })
    };
    const resourceMetadataDAL = {
      find: vi.fn(async (filter: { certificateId?: string; certificateRequestId?: string }) =>
        metadataRows.filter(
          (row) =>
            (filter.certificateId && row.certificateId === filter.certificateId) ||
            (filter.certificateRequestId && row.certificateRequestId === filter.certificateRequestId)
        )
      ),
      insertMany: vi.fn(async (rows: typeof metadataRows) => {
        metadataRows.push(...rows);
      })
    };
    const fns = DigiCertCertificateAuthorityFns({
      certificateAuthorityDAL: {
        findByIdWithAssociatedCa: vi
          .fn()
          .mockResolvedValue({ id: CA_ID, projectId: "project-1", externalCa: { type: CaType.DIGICERT } })
      },
      certificateDAL,
      certificateBodyDAL,
      certificateSecretDAL,
      certificateSyncDAL,
      pkiSyncDAL,
      resourceMetadataDAL,
      keyStore,
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
      kmsKeyService: {
        encryptWithKmsKey: vi.fn().mockResolvedValue(({ plainText }: { plainText: Buffer }) => ({
          cipherTextBlob: plainText
        }))
      }
    } as unknown as Parameters<typeof DigiCertCertificateAuthorityFns>[0]);

    return {
      fns,
      metadataRows,
      certificateDAL,
      certificateBodyDAL,
      certificateSyncDAL,
      pkiSyncDAL,
      resourceMetadataDAL,
      keyStore,
      lockRelease
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    client.downloadCertificatePem.mockResolvedValue(digicertCertificate.toString("pem"));
  });

  test("links the chain tail, carries over eligible syncs under pre-acquired filter locks and current predecessor metadata inside the transaction, and returns the replaced ID", async () => {
    const syncFilters = { profileIds: ["profile-1"] };
    const {
      fns,
      metadataRows,
      certificateDAL,
      certificateSyncDAL,
      pkiSyncDAL,
      resourceMetadataDAL,
      keyStore,
      lockRelease
    } = buildAttachFns(
      {
        "cert-a": { id: "cert-a", renewedByCertificateId: "cert-b", applicationId: "app-1" },
        "cert-b": {
          id: "cert-b",
          renewedByCertificateId: null,
          deletedAt: null,
          applicationId: "app-1"
        }
      },
      {
        pkiSyncs: [{ id: "sync-1", applicationId: "app-1", filters: syncFilters }]
      }
    );
    metadataRows.push(
      { key: "removed-during-dcv", value: "stale", orgId: "org-1", certificateRequestId: "req-1" },
      { key: "current-tag", value: "v2", orgId: "org-1", certificateId: "cert-b" }
    );

    const result = await fns.fetchAndAttachIssuedCertificate({
      caId: CA_ID,
      certificateRequest: { id: "req-1", profileId: "profile-1", commonName: "example.com" },
      digicertCertificateId: 50002,
      digicertOrderId: ORDER_ID,
      isRenewal: true,
      originalCertificateId: "cert-a",
      applicationId: "app-1"
    });

    expect(result.certificateId).toBe("cert-new");
    expect(result.replacedCertificateId).toBe("cert-b");
    expect(certificateSyncDAL.findPkiSyncIdsByCertificateId).toHaveBeenCalledWith("cert-b", PRIMARY_NODE);
    expect(pkiSyncDAL.find).toHaveBeenCalledWith({ applicationId: "app-1", $in: { id: ["sync-1"] } }, PRIMARY_NODE);
    expect(keyStore.acquireLock).toHaveBeenCalledWith(
      [KeyStorePrefixes.PkiSyncFilterLock("sync-1")],
      expect.any(Number),
      expect.any(Object)
    );
    expect(keyStore.acquireLock.mock.invocationCallOrder[0]).toBeLessThan(
      certificateDAL.transaction.mock.invocationCallOrder[0]
    );
    expect(lockRelease).toHaveBeenCalledTimes(1);
    expect(certificateDAL.create).toHaveBeenCalledWith(expect.objectContaining({ renewedFromCertificateId: null }), TX);
    expect(certificateDAL.findByIdForUpdate).toHaveBeenCalledWith("cert-b", TX);
    expect(certificateSyncDAL.findPkiSyncIdsByCertificateId).toHaveBeenCalledWith("cert-b", TX);
    expect(pkiSyncDAL.find).toHaveBeenCalledWith({ $in: { id: ["sync-1"] } }, TX);
    expect(certificateDAL.findCertificatesMatchingSyncFilters).toHaveBeenCalledWith(
      syncFilters,
      { projectId: "project-1", applicationId: "app-1", certificateId: "cert-new" },
      { tx: TX }
    );
    expect(certificateSyncDAL.addCertificates).toHaveBeenCalledWith(
      "sync-1",
      [{ certificateId: "cert-new", externalIdentifier: "ext-1" }],
      TX
    );
    expect(certificateSyncDAL.updateSyncMetadata).toHaveBeenCalledWith("sync-1", "cert-new", { isDefault: true }, TX);
    expect(certificateSyncDAL.clearSyncMetadataFlag).toHaveBeenCalledWith("sync-1", "isDefault", TX, ["cert-b"]);
    expect(resourceMetadataDAL.insertMany).toHaveBeenCalledTimes(1);
    expect(resourceMetadataDAL.insertMany).toHaveBeenCalledWith(
      [{ key: "current-tag", value: "v2", certificateId: "cert-new", orgId: "org-1" }],
      TX
    );
  });

  test("does not promote into a reassigned Application or carry over its syncs when the predecessor moved to another Application during validation", async () => {
    const { fns, metadataRows, certificateDAL, certificateSyncDAL, pkiSyncDAL, resourceMetadataDAL, keyStore } =
      buildAttachFns(
        {
          "cert-a": { id: "cert-a", renewedByCertificateId: "cert-b", applicationId: null },
          "cert-b": { id: "cert-b", renewedByCertificateId: null, deletedAt: null, applicationId: "app-b" }
        },
        {
          pkiSyncs: [{ id: "sync-app-b", applicationId: "app-b", filters: { profileIds: ["profile-1"] } }]
        }
      );
    metadataRows.push(
      { key: "req-tag", value: "from-request", orgId: "org-1", certificateRequestId: "req-1" },
      { key: "app-b-tag", value: "from-app-b", orgId: "org-1", certificateId: "cert-b" }
    );

    const result = await fns.fetchAndAttachIssuedCertificate({
      caId: CA_ID,
      certificateRequest: { id: "req-1", commonName: "example.com" },
      digicertCertificateId: 50002,
      digicertOrderId: ORDER_ID,
      isRenewal: true,
      originalCertificateId: "cert-a",
      applicationId: null
    });

    expect(result.certificateId).toBe("cert-new");
    expect(result.replacedCertificateId).toBeNull();
    expect(certificateDAL.create).toHaveBeenCalledWith(expect.objectContaining({ renewedFromCertificateId: null }), TX);
    expect(certificateDAL.findByIdForUpdate).toHaveBeenCalledWith("cert-b", TX);
    expect(certificateDAL.updateById).not.toHaveBeenCalled();
    expect(certificateSyncDAL.findPkiSyncIdsByCertificateId).not.toHaveBeenCalled();
    expect(pkiSyncDAL.find).not.toHaveBeenCalled();
    expect(keyStore.acquireLock).not.toHaveBeenCalled();
    expect(certificateSyncDAL.addCertificates).not.toHaveBeenCalled();
    expect(resourceMetadataDAL.insertMany).toHaveBeenCalledWith(
      [{ key: "req-tag", value: "from-request", certificateId: "cert-new", orgId: "org-1" }],
      TX
    );
  });

  test("skips Application-scoped syncs whose locked filters exclude the renewed certificate or that were not locked, while keeping manual and matching syncs", async () => {
    const matchingFilters = { profileIds: ["profile-1"] };
    const excludedFilters = { certificateOrderIds: ["other-order"] };
    const { fns, certificateDAL, certificateSyncDAL, keyStore } = buildAttachFns(
      {
        "cert-a": { id: "cert-a", renewedByCertificateId: null, deletedAt: null, applicationId: "app-1" }
      },
      {
        syncIds: [
          "sync-manual",
          "sync-matched",
          "sync-excluded",
          "sync-narrowed-concurrently",
          "sync-empty-filters",
          "sync-unlocked-new",
          "sync-other-app"
        ],
        appPkiSyncs: [
          { id: "sync-narrowed-concurrently", applicationId: "app-1", filters: matchingFilters },
          { id: "sync-matched", applicationId: "app-1", filters: matchingFilters },
          { id: "sync-excluded", applicationId: "app-1", filters: excludedFilters },
          { id: "sync-empty-filters", applicationId: "app-1", filters: null }
        ],
        pkiSyncs: [
          { id: "sync-manual", applicationId: null, filters: null },
          { id: "sync-matched", applicationId: "app-1", filters: matchingFilters },
          { id: "sync-excluded", applicationId: "app-1", filters: excludedFilters },
          { id: "sync-narrowed-concurrently", applicationId: "app-1", filters: excludedFilters },
          { id: "sync-empty-filters", applicationId: "app-1", filters: null },
          { id: "sync-unlocked-new", applicationId: "app-1", filters: matchingFilters },
          { id: "sync-other-app", applicationId: "app-2", filters: matchingFilters }
        ],
        matchedFiltersBySync: (filters) => filters === matchingFilters
      }
    );

    const result = await fns.fetchAndAttachIssuedCertificate({
      caId: CA_ID,
      certificateRequest: { id: "req-1", profileId: "profile-1", commonName: "example.com" },
      digicertCertificateId: 50002,
      digicertOrderId: ORDER_ID,
      isRenewal: true,
      originalCertificateId: "cert-a",
      applicationId: "app-1"
    });

    expect(result.replacedCertificateId).toBe("cert-a");
    expect(keyStore.acquireLock.mock.calls.map(([keys]) => keys as string[])).toEqual([
      [KeyStorePrefixes.PkiSyncFilterLock("sync-empty-filters")],
      [KeyStorePrefixes.PkiSyncFilterLock("sync-excluded")],
      [KeyStorePrefixes.PkiSyncFilterLock("sync-matched")],
      [KeyStorePrefixes.PkiSyncFilterLock("sync-narrowed-concurrently")]
    ]);
    expect(certificateDAL.findCertificatesMatchingSyncFilters).toHaveBeenCalledTimes(3);
    expect(certificateSyncDAL.addCertificates).toHaveBeenCalledTimes(2);
    expect(certificateSyncDAL.addCertificates).toHaveBeenCalledWith(
      "sync-manual",
      [{ certificateId: "cert-new", externalIdentifier: "ext-1" }],
      TX
    );
    expect(certificateSyncDAL.addCertificates).toHaveBeenCalledWith(
      "sync-matched",
      [{ certificateId: "cert-new", externalIdentifier: "ext-1" }],
      TX
    );
    expect(certificateSyncDAL.addCertificates).not.toHaveBeenCalledWith("sync-excluded", expect.anything(), TX);
    expect(certificateSyncDAL.addCertificates).not.toHaveBeenCalledWith(
      "sync-narrowed-concurrently",
      expect.anything(),
      TX
    );
    expect(certificateSyncDAL.addCertificates).not.toHaveBeenCalledWith("sync-empty-filters", expect.anything(), TX);
    expect(certificateSyncDAL.addCertificates).not.toHaveBeenCalledWith("sync-unlocked-new", expect.anything(), TX);
    expect(certificateSyncDAL.addCertificates).not.toHaveBeenCalledWith("sync-other-app", expect.anything(), TX);
  });

  test("locks only the Application syncs the predecessor is linked to, not every sync in the Application", async () => {
    const syncFilters = { profileIds: ["profile-1"] };
    const { fns, keyStore, certificateSyncDAL } = buildAttachFns(
      {
        "cert-a": { id: "cert-a", renewedByCertificateId: null, deletedAt: null, applicationId: "app-1" }
      },
      {
        syncIds: ["sync-linked"],
        appPkiSyncs: [
          { id: "sync-linked", applicationId: "app-1", filters: syncFilters },
          { id: "sync-unlinked", applicationId: "app-1", filters: syncFilters }
        ],
        pkiSyncs: [{ id: "sync-linked", applicationId: "app-1", filters: syncFilters }]
      }
    );

    await fns.fetchAndAttachIssuedCertificate({
      caId: CA_ID,
      certificateRequest: { id: "req-1", profileId: "profile-1", commonName: "example.com" },
      digicertCertificateId: 50002,
      digicertOrderId: ORDER_ID,
      isRenewal: true,
      originalCertificateId: "cert-a",
      applicationId: "app-1"
    });

    expect(keyStore.acquireLock.mock.calls.map(([keys]) => keys as string[])).toEqual([
      [KeyStorePrefixes.PkiSyncFilterLock("sync-linked")]
    ]);
    expect(certificateSyncDAL.addCertificates).toHaveBeenCalledWith(
      "sync-linked",
      [{ certificateId: "cert-new", externalIdentifier: "ext-1" }],
      TX
    );
  });

  test("returns null replacedCertificateId and skips sync carryover when the renewal chain loops or predecessor is deleted", async () => {
    const looped = buildAttachFns({
      "cert-a": { id: "cert-a", renewedByCertificateId: "cert-b" },
      "cert-b": { id: "cert-b", renewedByCertificateId: "cert-a" }
    });
    const loopedResult = await looped.fns.fetchAndAttachIssuedCertificate({
      caId: CA_ID,
      certificateRequest: { id: "req-1", commonName: "example.com" },
      digicertCertificateId: 50002,
      digicertOrderId: ORDER_ID,
      isRenewal: true,
      originalCertificateId: "cert-a"
    });
    expect(loopedResult.replacedCertificateId).toBeNull();
    expect(looped.certificateSyncDAL.findPkiSyncIdsByCertificateId).not.toHaveBeenCalled();

    const deleted = buildAttachFns({
      "cert-a": { id: "cert-a", renewedByCertificateId: null, deletedAt: new Date() }
    });
    const deletedResult = await deleted.fns.fetchAndAttachIssuedCertificate({
      caId: CA_ID,
      certificateRequest: { id: "req-2", commonName: "example.com" },
      digicertCertificateId: 50003,
      digicertOrderId: ORDER_ID,
      isRenewal: true,
      originalCertificateId: "cert-a"
    });
    expect(deletedResult.replacedCertificateId).toBeNull();
    expect(deleted.certificateSyncDAL.findPkiSyncIdsByCertificateId).not.toHaveBeenCalled();
  });

  test("aborts the transaction without carrying over syncs when onAttachCertificate declines attachment", async () => {
    const { fns, certificateBodyDAL, certificateSyncDAL } = buildAttachFns({
      "cert-a": { id: "cert-a", renewedByCertificateId: null, deletedAt: null }
    });

    const result = await fns.fetchAndAttachIssuedCertificate({
      caId: CA_ID,
      certificateRequest: { id: "req-1", commonName: "example.com" },
      digicertCertificateId: 50002,
      digicertOrderId: ORDER_ID,
      isRenewal: true,
      originalCertificateId: "cert-a",
      onAttachCertificate: vi.fn().mockResolvedValue(false)
    });

    expect(result.certificateId).toBeNull();
    expect(result.replacedCertificateId).toBeNull();
    expect(certificateBodyDAL.create).not.toHaveBeenCalled();
    expect(certificateSyncDAL.findPkiSyncIdsByCertificateId).not.toHaveBeenCalled();
  });
});
