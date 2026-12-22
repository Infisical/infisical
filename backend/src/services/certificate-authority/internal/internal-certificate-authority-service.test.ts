import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { getPqcCrypto, initializePqcSupport } from "@app/lib/crypto/pqc";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { BadRequestError } from "@app/lib/errors";
import { buildCertificateQuotaKey } from "@app/services/certificate-common/certificate-quota-key";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";
import { CertKeySource } from "@app/services/signer/signer-enums";

import { CaStatus, InternalCaType } from "../certificate-authority-enums";
import { deleteCaAndReleaseExternalKey, rebuildCaCrlAfterChange } from "../certificate-authority-fns";
import { internalCertificateAuthorityServiceFactory } from "./internal-certificate-authority-service";

vi.mock("../certificate-authority-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../certificate-authority-fns")>()),
  rebuildCaCrlAfterChange: vi.fn(async () => ({ isRegenerated: true })),
  deleteCaAndReleaseExternalKey: vi.fn(async () => ({}))
}));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({})
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CA_ID = "ca-1";
const PROJECT_ID = "project-1";
const CREATOR_ACTOR = { org: { id: "org-1" }, principal: { kind: "user", id: "user-1" } } as unknown as TActorContext;
const STORED_CRL_VALIDITY_DAYS = 7;
const PRIMARY = { primary: true };

const buildService = ({
  caCrl = false,
  storedCrlValidityDays = STORED_CRL_VALIDITY_DAYS,
  notAfter = null as Date | null,
  hasDeleteProtection = false,
  pkiPqc = false,
  internalCa = {} as Record<string, unknown>,
  extraDeps = {} as Record<string, unknown>
} = {}) => {
  const calls: string[] = [];
  vi.mocked(rebuildCaCrlAfterChange).mockImplementation(async () => {
    calls.push("rebuild");
    return { isRegenerated: true };
  });

  const ca = {
    id: CA_ID,
    name: "root-ca",
    projectId: PROJECT_ID,
    status: CaStatus.ACTIVE,
    enableDirectIssuance: true,
    hasDeleteProtection,
    internalCa: {
      id: "internal-1",
      crlValidityDays: storedCrlValidityDays,
      crlDistributionPointUrls: [],
      notAfter,
      ...internalCa
    }
  };

  const findByIdWithAssociatedCa = vi.fn(async () => ca);
  const updateCaRow = vi.fn();

  const internalCertificateAuthorityDAL = {
    update: vi.fn(async () => {
      calls.push("store");
      return [];
    })
  };

  const service = internalCertificateAuthorityServiceFactory({
    certificateAuthorityDAL: {
      findByIdWithAssociatedCa,
      primaryNode: vi.fn(() => PRIMARY),
      updateById: updateCaRow,
      transaction: vi.fn(async (cb: (tx: unknown) => unknown) => {
        const result = await cb({});
        calls.push("commit");
        return result;
      }),
      countCasByOrgId: vi.fn(async () => 0),
      countInternalCasByOrgId: vi.fn(async () => 0)
    },
    internalCertificateAuthorityDAL,
    projectDAL: { findById: vi.fn(async () => ({ id: PROJECT_ID, orgId: "org-1" })) },
    projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
    pkiResourcePermissionService: { getResourcePermission: vi.fn(async () => ({ can: () => true, assert: vi.fn() })) },
    pkiResourceAccessService: { grantCreatorFullAccess: vi.fn(), deleteAllResourceGrants: vi.fn() },
    certificateProfileDAL: { findByCaId: vi.fn(async () => []) },
    licenseService: new FakeLicenseService().setPlan("org-1", {
      caCrl,
      pkiOcsp: false,
      pkiPqc,
      maxCas: null,
      maxInternalCas: null
    }),
    ...extraDeps
  } as never);

  return { service, calls, internalCertificateAuthorityDAL, findByIdWithAssociatedCa, updateCaRow };
};

describe("internal CA CRL validity", () => {
  test("refuses to change the validity on a plan without CRLs and stores nothing", async () => {
    const { service, calls } = buildService({ caCrl: false });

    await expect(service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: 30 })).rejects.toBeInstanceOf(
      BadRequestError
    );
    expect(calls).toEqual([]);
  });

  test("accepts the stored validity resent on a plan without CRLs and does not rebuild", async () => {
    const { service, calls } = buildService({ caCrl: false });

    await service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: STORED_CRL_VALIDITY_DAYS });

    expect(calls).toEqual(["store", "commit"]);
  });

  test("lets a plan without CRLs move a custom validity back to the default", async () => {
    const { service, calls } = buildService({ caCrl: false, storedCrlValidityDays: 30 });

    await service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: STORED_CRL_VALIDITY_DAYS });

    expect(calls).toEqual(["store", "commit", "rebuild"]);
  });

  test("refuses a validity change on an expired CA and stores nothing", async () => {
    const { service, calls } = buildService({ caCrl: true, notAfter: new Date(Date.now() - 60_000) });

    await expect(service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: 30 })).rejects.toThrow(
      "expired"
    );
    expect(calls).toEqual([]);
  });

  test("rebuilds the CRL after the new validity is committed", async () => {
    const { service, calls } = buildService({ caCrl: true });

    await service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: 1 });

    expect(calls).toEqual(["store", "commit", "rebuild"]);
  });

  test("returns a CRL warning when the CRL cannot be regenerated after the validity change", async () => {
    const { service } = buildService({ caCrl: true });
    const reason = "Failed to sign the CRL.";
    vi.mocked(rebuildCaCrlAfterChange).mockResolvedValueOnce({ isRegenerated: false, reason });

    const updatedCa = await service.updateCaById({ isInternal: true, caId: CA_ID, crlValidityDays: 1 });

    expect(updatedCa.crlWarning).toBe(reason);
  });

  test("returns no CRL warning when the validity is unchanged", async () => {
    const { service } = buildService({ caCrl: true });

    const updatedCa = await service.updateCaById({
      isInternal: true,
      caId: CA_ID,
      crlValidityDays: STORED_CRL_VALIDITY_DAYS
    });

    expect(updatedCa.crlWarning).toBeUndefined();
  });

  test("refuses to create a CA with a custom validity on a plan without CRLs", async () => {
    const { service } = buildService({ caCrl: false });

    await expect(
      service.createCa({
        isInternal: true,
        projectId: PROJECT_ID,
        creatorActor: CREATOR_ACTOR,
        type: InternalCaType.ROOT,
        commonName: "Root CA",
        organization: "",
        ou: "",
        country: "",
        province: "",
        locality: "",
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        crlValidityDays: 30
      })
    ).rejects.toThrow("CRL validity");
  });

  test("refuses to create a root CA whose notAfter has already passed", async () => {
    const { service } = buildService({ caCrl: true });

    await expect(
      service.createCa({
        isInternal: true,
        projectId: PROJECT_ID,
        creatorActor: CREATOR_ACTOR,
        type: InternalCaType.ROOT,
        commonName: "Root CA",
        organization: "",
        ou: "",
        country: "",
        province: "",
        locality: "",
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        notAfter: new Date(Date.now() - 60_000).toISOString()
      })
    ).rejects.toThrow("CA notAfter date");
  });

  test("refuses to create a root CA whose notAfter is before its notBefore", async () => {
    const { service } = buildService({ caCrl: true });

    await expect(
      service.createCa({
        isInternal: true,
        projectId: PROJECT_ID,
        creatorActor: CREATOR_ACTOR,
        type: InternalCaType.ROOT,
        commonName: "Root CA",
        organization: "",
        ou: "",
        country: "",
        province: "",
        locality: "",
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        notBefore: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        notAfter: new Date(Date.now() + 86_400_000).toISOString()
      })
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

describe("internal CA delete protection", () => {
  const actor = { org: { id: "org-1" } } as never;

  test("refuses to delete a protected CA and deletes nothing", async () => {
    vi.mocked(deleteCaAndReleaseExternalKey).mockClear();
    const { service, findByIdWithAssociatedCa } = buildService({ hasDeleteProtection: true });

    await expect(service.deleteCaById({ caId: CA_ID, actor })).rejects.toThrow(
      'Certificate authority "root-ca" has delete protection enabled'
    );
    expect(findByIdWithAssociatedCa).toHaveBeenCalledWith(CA_ID, PRIMARY);
    expect(deleteCaAndReleaseExternalKey).not.toHaveBeenCalled();
  });

  test("deletes a CA without protection", async () => {
    vi.mocked(deleteCaAndReleaseExternalKey).mockClear();
    const { service } = buildService({ hasDeleteProtection: false });

    await service.deleteCaById({ caId: CA_ID, actor });

    expect(deleteCaAndReleaseExternalKey).toHaveBeenCalledTimes(1);
  });
});

describe("internal CA delete protection updates", () => {
  test("saves a protection-only change on the CA row", async () => {
    const { service, updateCaRow } = buildService();

    await service.updateCaById({ isInternal: true, caId: CA_ID, hasDeleteProtection: true });

    expect(updateCaRow).toHaveBeenCalledWith(
      CA_ID,
      expect.objectContaining({ hasDeleteProtection: true }),
      expect.anything()
    );
  });

  test.each([true, false])(
    "does not write an unchanged protection (%s) sent by an Operator on the legacy update",
    async (stored) => {
      const { service, updateCaRow } = buildService({
        hasDeleteProtection: stored,
        extraDeps: {
          pkiResourcePermissionService: {
            getResourcePermission: vi.fn(async () => ({
              can: () => true,
              assert: ({ action }: { action: string }) => {
                if (action === "manage-delete-protection") throw new PermissionDeniedError({ message: "denied" });
              }
            }))
          }
        }
      });

      await service.updateCaById({
        isInternal: false,
        actor: CREATOR_ACTOR,
        caId: CA_ID,
        hasDeleteProtection: stored,
        status: CaStatus.DISABLED
      });

      expect(updateCaRow).toHaveBeenCalledTimes(1);
      expect(updateCaRow.mock.calls[0][1]).toMatchObject({ status: CaStatus.DISABLED });
      expect((updateCaRow.mock.calls[0][1] as { hasDeleteProtection?: boolean }).hasDeleteProtection).toBeUndefined();
    }
  );
});

describe("deprecated CA routes certificate quota", () => {
  const signing = { name: "ECDSA", hash: "SHA-256" };
  const allowAll = { getProjectPermission: async () => ({ assert: () => undefined, can: () => true }) };
  const ca = {
    id: CA_ID,
    projectId: PROJECT_ID,
    status: "active",
    enableDirectIssuance: true,
    internalCa: { id: "i-1", activeCaCertId: "cc-1", notAfter: null, keyAlgorithm: "ECDSA_P256" }
  };

  test.each([
    ["issueCertFromCa", "a.example.test", "b.example.test", "b.example.test"],
    ["issueCertFromCa", "a.example.test", "Alpha\tBeta", "Alpha\tBeta"],
    ["issueCertFromCa", "a.example.test", "Alpha\t\tBeta", "Alpha\t\tBeta"],
    ["signCertFromCa", "a.example.test", "b.example.test", "a.example.test"],
    ["signCertFromCa", "Alpha\tBeta", "b.example.test", "Alpha\tBeta"]
  ] as const)(
    "%s refuses a Free org at its certificate limit, keyed on the commonName it signs and stores (CSR %j, body %j)",
    async (method, csrCommonName, bodyCommonName, signedCommonName) => {
      const storedKey = buildCertificateQuotaKey({ commonName: signedCommonName, altNames: null });
      const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify"
      ])) as CryptoKeyPair;
      const caCert = await x509.X509CertificateGenerator.createSelfSigned({
        name: "CN=ca",
        notAfter: new Date(Date.now() + 86400000 * 3650),
        signingAlgorithm: signing,
        keys
      });
      const csr = await x509.Pkcs10CertificateRequestGenerator.create({
        name: [{ CN: [{ utf8String: csrCommonName }] }, { O: [{ utf8String: "Acme" }] }] as never,
        signingAlgorithm: signing,
        keys
      });
      const service = internalCertificateAuthorityServiceFactory({
        certificateAuthorityDAL: { findByIdWithAssociatedCa: async () => ca },
        certificateAuthorityCertDAL: { findById: async () => ({ encryptedCertificate: Buffer.from("x") }) },
        certificateAuthoritySecretDAL: { findOne: async () => ({ keySource: CertKeySource.AwsKms }) },
        certificateAuthorityCrlDAL: { findOne: async () => ({ id: "crl-1" }) },
        caKeySourceService: { buildSigner: async () => ({}) },
        kmsDataKeyService: { getProjectCertificateKmsKeyId: async () => "kms" },
        kmsKeyService: { decryptWithKmsKey: async () => async () => Buffer.from(caCert.rawData) },
        projectDAL: { findById: async () => ({ id: PROJECT_ID, orgId: "org-1" }) },
        projectPermissionService: allowAll,
        licenseService: new FakeLicenseService().setPlan("org-1", { maxCertificates: 5 }),
        certManagerService: {
          countActiveCertificateQuota: async () => ({ total: 5, wildcard: 0 }),
          getCertificateQuotaKeyStatus: async (_orgId: string | undefined, quotaKey: string) => ({
            isActive: quotaKey !== storedKey,
            hasWildcard: false
          }),
          resolveRootOrgId: async () => "org-1"
        },
        keyStore: { getItem: async () => null, setItemWithExpiry: vi.fn(), deleteItem: vi.fn() }
      } as never);
      const actor = { principal: { type: ActorType.USER, id: "user-1" }, org: { id: "org-1", rootOrgId: "org-1" } };
      const dto = { caId: CA_ID, actor, commonName: bodyCommonName, enforceCertificateQuota: true };
      const csrField = method === "signCertFromCa" && { csr: csr.toString("pem") };
      await expect(service[method]({ ...dto, ...csrField } as never)).rejects.toThrow("plan limit reached");
    }
  );
});

describe("composite key algorithm guards", () => {
  const COMPOSITE_CA_ALGORITHM = CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512;
  const subject = (cn: string) => `CN=${cn}`;
  const caExtensions = [new x509.BasicConstraintsExtension(true, undefined, true)];
  const startOfYesterday = new Date(Date.now() - 86_400_000);
  const nextYear = new Date(Date.now() + 730 * 86_400_000);
  const ecdsa = { name: "ECDSA", namedCurve: "P-256" };
  const signing = { name: "ECDSA", hash: "SHA-256" };

  const issueEcCaCertificate = async (cn: string, issuer?: { cert: x509.X509Certificate; key: CryptoKey }) => {
    const keys = (await webcrypto.subtle.generateKey(ecdsa, true, ["sign", "verify"])) as CryptoKeyPair;
    const cert = issuer
      ? await x509.X509CertificateGenerator.create({
          serialNumber: "02",
          subject: subject(cn),
          issuer: issuer.cert.subject,
          notBefore: startOfYesterday,
          notAfter: nextYear,
          signingKey: issuer.key,
          publicKey: keys.publicKey,
          signingAlgorithm: signing,
          extensions: caExtensions
        })
      : await x509.X509CertificateGenerator.createSelfSigned({
          serialNumber: "01",
          name: subject(cn),
          notBefore: startOfYesterday,
          notAfter: nextYear,
          keys,
          signingAlgorithm: signing,
          extensions: caExtensions
        });
    return { cert, key: keys.privateKey };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("installing a certificate", () => {
    test.each([
      ["EC", async () => issueEcCaCertificate("parent-ca")],
      [
        "RSA",
        async () => {
          const keys = (await webcrypto.subtle.generateKey(
            {
              name: "RSASSA-PKCS1-v1_5",
              modulusLength: 2048,
              publicExponent: new Uint8Array([1, 0, 1]),
              hash: "SHA-256"
            },
            true,
            ["sign", "verify"]
          )) as CryptoKeyPair;
          const cert = await x509.X509CertificateGenerator.createSelfSigned({
            serialNumber: "01",
            name: subject("parent-ca"),
            notBefore: startOfYesterday,
            notAfter: nextYear,
            keys,
            signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            extensions: caExtensions
          });
          return { cert, key: keys.privateKey };
        }
      ]
    ])("refuses a composite CA certificate under a %s parent and stores nothing", async (_label, buildParent) => {
      const parent = await buildParent();
      const keys = (await webcrypto.subtle.generateKey(ecdsa, true, ["sign", "verify"])) as CryptoKeyPair;
      const child = await x509.X509CertificateGenerator.create({
        serialNumber: "02",
        subject: subject("composite-intermediate"),
        issuer: parent.cert.subject,
        notBefore: startOfYesterday,
        notAfter: nextYear,
        signingKey: parent.key,
        publicKey: keys.publicKey,
        signingAlgorithm: parent.key.algorithm.name === "ECDSA" ? signing : { name: "RSASSA-PKCS1-v1_5" },
        extensions: caExtensions
      });
      const { service, internalCertificateAuthorityDAL } = buildService({
        internalCa: {
          type: InternalCaType.INTERMEDIATE,
          keyAlgorithm: COMPOSITE_CA_ALGORITHM,
          commonName: "composite-intermediate",
          organization: "",
          ou: "",
          country: "",
          province: "",
          locality: "",
          maxPathLength: null,
          parentCaId: null,
          activeCaCertId: null
        }
      });

      const result = service.importCertToCa({
        isInternal: true,
        caId: CA_ID,
        certificate: child.toString("pem"),
        certificateChain: parent.cert.toString("pem")
      } as never);

      await expect(result).rejects.toBeInstanceOf(BadRequestError);
      await expect(result).rejects.toThrow("Only a composite certificate authority can issue");
      await expect(result).rejects.toThrow(/uses (EC_prime256v1|RSA_\d+)\./);
      expect(internalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
    });
  });

  describe("creating a CA", () => {
    test("refuses an Ed25519 composite algorithm in FIPS mode", async () => {
      vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(true);
      const { service } = buildService({ caCrl: true, pkiPqc: true });

      await expect(
        service.createCa({
          isInternal: true,
          projectId: PROJECT_ID,
          creatorActor: CREATOR_ACTOR,
          type: InternalCaType.ROOT,
          commonName: "Root CA",
          organization: "",
          ou: "",
          country: "",
          province: "",
          locality: "",
          keyAlgorithm: CertKeyAlgorithm.MLDSA65_ED25519_SHA512
        })
      ).rejects.toThrow("FIPS mode");
    });
  });

  describe("installing a composite certificate with its chain", () => {
    let isOpensslAvailable = false;

    beforeAll(async () => {
      isOpensslAvailable = await verifyPqcOpenSSLAvailability();
      if (isOpensslAvailable) await initializePqcSupport();
    });

    afterAll(() => {
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    });

    const buildCompositeUnderClassicalRoot = async () => {
      const compositeAlg = { name: COMPOSITE_CA_ALGORITHM };
      const generateCompositeKeys = async () =>
        (await getPqcCrypto().subtle.generateKey(compositeAlg, true, ["sign", "verify"])) as CryptoKeyPair;
      const exportSpki = async (keys: CryptoKeyPair) => getPqcCrypto().subtle.exportKey("spki", keys.publicKey);
      const parentKeys = await generateCompositeKeys();
      const childKeys = await generateCompositeKeys();

      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
      const root = await issueEcCaCertificate("classical-root");
      const parent = await x509.X509CertificateGenerator.create({
        serialNumber: "03",
        subject: subject("composite-parent"),
        issuer: root.cert.subject,
        notBefore: startOfYesterday,
        notAfter: nextYear,
        signingKey: root.key,
        publicKey: await exportSpki(parentKeys),
        signingAlgorithm: signing,
        extensions: caExtensions
      });
      x509.cryptoProvider.set(getPqcCrypto());
      const child = await x509.X509CertificateGenerator.create({
        serialNumber: "04",
        subject: subject("composite-intermediate"),
        issuer: parent.subject,
        notBefore: startOfYesterday,
        notAfter: nextYear,
        signingKey: parentKeys.privateKey,
        publicKey: await exportSpki(childKeys),
        signingAlgorithm: compositeAlg,
        extensions: caExtensions
      });
      return { root: root.cert, parent, child };
    };

    const importComposite = (certificate: string, certificateChain: string) => {
      const { service, internalCertificateAuthorityDAL } = buildService({
        internalCa: {
          type: InternalCaType.INTERMEDIATE,
          keyAlgorithm: COMPOSITE_CA_ALGORITHM,
          commonName: "composite-intermediate",
          organization: "",
          ou: "",
          country: "",
          province: "",
          locality: "",
          maxPathLength: null,
          parentCaId: null,
          activeCaCertId: null
        }
      });
      const result = service.importCertToCa({
        isInternal: true,
        caId: CA_ID,
        certificate,
        certificateChain
      } as never);
      return { result, internalCertificateAuthorityDAL };
    };

    test("refuses a composite parent signed by a classical root", async ({ skip }) => {
      if (!isOpensslAvailable) skip();
      const { root, parent, child } = await buildCompositeUnderClassicalRoot();

      const { result, internalCertificateAuthorityDAL } = importComposite(
        child.toString("pem"),
        `${parent.toString("pem")}\n${root.toString("pem")}`
      );

      await expect(result).rejects.toBeInstanceOf(BadRequestError);
      await expect(result).rejects.toThrow("'CN=classical-root' in it uses EC_prime256v1");
      expect(internalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
    });

    test("refuses a chain whose topmost certificate is not self-issued and has a classical signature", async ({
      skip
    }) => {
      if (!isOpensslAvailable) skip();
      const { parent, child } = await buildCompositeUnderClassicalRoot();

      const { result, internalCertificateAuthorityDAL } = importComposite(
        child.toString("pem"),
        parent.toString("pem")
      );

      await expect(result).rejects.toBeInstanceOf(BadRequestError);
      await expect(result).rejects.toThrow(
        "The certificate chain ends at 'CN=composite-parent', which was signed with ECDSA-SHA256, so the certificate authority that issued it doesn't have a composite key"
      );
      expect(internalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
    });

    test("refuses a chain whose topmost certificate has the same subject and issuer but an RSA signature", async ({
      skip
    }) => {
      if (!isOpensslAvailable) skip();
      const compositeAlg = { name: COMPOSITE_CA_ALGORITHM };
      const generateCompositeKeys = async () =>
        (await getPqcCrypto().subtle.generateKey(compositeAlg, true, ["sign", "verify"])) as CryptoKeyPair;
      const exportSpki = async (keys: CryptoKeyPair) => getPqcCrypto().subtle.exportKey("spki", keys.publicKey);
      const linkKeys = await generateCompositeKeys();
      const childKeys = await generateCompositeKeys();

      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
      const oldRootKeys = (await webcrypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"]
      )) as CryptoKeyPair;
      const linkCert = await x509.X509CertificateGenerator.create({
        serialNumber: "0a",
        subject: subject("rollover-root"),
        issuer: subject("rollover-root"),
        notBefore: startOfYesterday,
        notAfter: nextYear,
        signingKey: oldRootKeys.privateKey,
        publicKey: await exportSpki(linkKeys),
        signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        extensions: caExtensions
      });
      x509.cryptoProvider.set(getPqcCrypto());
      const child = await x509.X509CertificateGenerator.create({
        serialNumber: "0b",
        subject: subject("composite-intermediate"),
        issuer: linkCert.subject,
        notBefore: startOfYesterday,
        notAfter: nextYear,
        signingKey: linkKeys.privateKey,
        publicKey: await exportSpki(childKeys),
        signingAlgorithm: compositeAlg,
        extensions: caExtensions
      });

      const { result, internalCertificateAuthorityDAL } = importComposite(
        child.toString("pem"),
        linkCert.toString("pem")
      );

      await expect(result).rejects.toBeInstanceOf(BadRequestError);
      await expect(result).rejects.toThrow(
        "The certificate chain ends at 'CN=rollover-root', which was signed with RSA-SHA256"
      );
      expect(internalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
    });

    test("accepts a chain without the root when its topmost certificate has a composite signature", async ({
      skip
    }) => {
      if (!isOpensslAvailable) skip();
      const compositeAlg = { name: COMPOSITE_CA_ALGORITHM };
      const generateCompositeKeys = async () =>
        (await getPqcCrypto().subtle.generateKey(compositeAlg, true, ["sign", "verify"])) as CryptoKeyPair;
      const exportSpki = async (keys: CryptoKeyPair) => getPqcCrypto().subtle.exportKey("spki", keys.publicKey);
      const rootKeys = await generateCompositeKeys();
      const parentKeys = await generateCompositeKeys();
      const childKeys = await generateCompositeKeys();

      x509.cryptoProvider.set(getPqcCrypto());
      const parent = await x509.X509CertificateGenerator.create({
        serialNumber: "08",
        subject: subject("composite-parent"),
        issuer: subject("composite-root"),
        notBefore: startOfYesterday,
        notAfter: nextYear,
        signingKey: rootKeys.privateKey,
        publicKey: await exportSpki(parentKeys),
        signingAlgorithm: compositeAlg,
        extensions: caExtensions
      });
      const child = await x509.X509CertificateGenerator.create({
        serialNumber: "09",
        subject: subject("composite-intermediate"),
        issuer: parent.subject,
        notBefore: startOfYesterday,
        notAfter: nextYear,
        signingKey: parentKeys.privateKey,
        publicKey: await exportSpki(childKeys),
        signingAlgorithm: compositeAlg,
        extensions: caExtensions
      });

      const { result } = importComposite(child.toString("pem"), parent.toString("pem"));
      const error = (await result.catch((err: unknown) => err)) as Error | undefined;

      expect(error?.message ?? "").not.toContain("The certificate chain ends at");
    });

    test("does not bind parentCaId when an external composite issuer shares a serial number with a managed RSA CA", async ({
      skip
    }) => {
      if (!isOpensslAvailable) skip();
      const compositeAlg = { name: COMPOSITE_CA_ALGORITHM };
      const generateCompositeKeys = async () =>
        (await getPqcCrypto().subtle.generateKey(compositeAlg, true, ["sign", "verify"])) as CryptoKeyPair;
      const exportSpki = async (keys: CryptoKeyPair) => getPqcCrypto().subtle.exportKey("spki", keys.publicKey);
      const externalParentKeys = await generateCompositeKeys();
      const childKeys = await generateCompositeKeys();

      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
      const managedRsaKeys = (await webcrypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"]
      )) as CryptoKeyPair;
      const managedRsaCert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "deadbeef",
        name: subject("managed-rsa-root"),
        notBefore: startOfYesterday,
        notAfter: nextYear,
        keys: managedRsaKeys,
        signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        extensions: caExtensions
      });

      x509.cryptoProvider.set(getPqcCrypto());
      const externalParentCert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "deadbeef",
        name: subject("external-composite-root"),
        notBefore: startOfYesterday,
        notAfter: nextYear,
        keys: externalParentKeys,
        signingAlgorithm: compositeAlg,
        extensions: caExtensions
      });
      const childCert = await x509.X509CertificateGenerator.create({
        serialNumber: "05",
        subject: subject("composite-intermediate"),
        issuer: externalParentCert.subject,
        notBefore: startOfYesterday,
        notAfter: nextYear,
        signingKey: externalParentKeys.privateKey,
        publicKey: await exportSpki(childKeys),
        signingAlgorithm: compositeAlg,
        extensions: caExtensions
      });

      const childPkcs8 = Buffer.from(await getPqcCrypto().subtle.exportKey("pkcs8", childKeys.privateKey));

      const managedRsaCa = {
        id: "rsa-parent-ca",
        name: "managed-rsa-root",
        projectId: PROJECT_ID,
        status: CaStatus.ACTIVE,
        internalCa: {
          id: "internal-rsa-1",
          type: InternalCaType.ROOT,
          keyAlgorithm: CertKeyAlgorithm.RSA_2048,
          activeCaCertId: "rsa-cert-1",
          serialNumber: managedRsaCert.serialNumber
        }
      };

      const { service, internalCertificateAuthorityDAL } = buildService({
        internalCa: {
          type: InternalCaType.INTERMEDIATE,
          keyAlgorithm: COMPOSITE_CA_ALGORITHM,
          commonName: "composite-intermediate",
          organization: "",
          ou: "",
          country: "",
          province: "",
          locality: "",
          maxPathLength: null,
          parentCaId: null,
          activeCaCertId: null
        },
        extraDeps: {
          certificateAuthorityDAL: {
            findByIdWithAssociatedCa: vi.fn(async () => ({
              id: CA_ID,
              name: "composite-intermediate",
              projectId: PROJECT_ID,
              status: CaStatus.PENDING_CERTIFICATE,
              enableDirectIssuance: true,
              internalCa: {
                id: "internal-1",
                type: InternalCaType.INTERMEDIATE,
                keyAlgorithm: COMPOSITE_CA_ALGORITHM,
                commonName: "composite-intermediate",
                organization: "",
                ou: "",
                country: "",
                province: "",
                locality: "",
                maxPathLength: null,
                parentCaId: null,
                activeCaCertId: null,
                crlValidityDays: STORED_CRL_VALIDITY_DAYS,
                crlDistributionPointUrls: []
              }
            })),
            findWithAssociatedCa: vi.fn(async () => [managedRsaCa]),
            updateById: vi.fn(async () => ({}))
          },
          certificateAuthorityCertDAL: {
            findById: vi.fn(async (id: string) =>
              id === "rsa-cert-1" ? { id, encryptedCertificate: Buffer.from(managedRsaCert.rawData) } : undefined
            ),
            transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb({})),
            create: vi.fn(async () => ({ id: "new-ca-cert-1" }))
          },
          certificateAuthoritySecretDAL: {
            findOne: vi.fn(async () => ({ id: "ca-secret-1", encryptedPrivateKey: childPkcs8 }))
          },
          kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn(async () => "kms-1") },
          kmsKeyService: {
            encryptWithKmsKey: vi.fn(async () => async ({ plainText }: { plainText: Buffer }) => ({
              cipherTextBlob: plainText
            })),
            decryptWithKmsKey: vi.fn(
              async () =>
                async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
                  cipherTextBlob
            )
          }
        }
      });

      await service.importCertToCa({
        isInternal: true,
        caId: CA_ID,
        certificate: childCert.toString("pem"),
        certificateChain: externalParentCert.toString("pem")
      } as never);

      expect(internalCertificateAuthorityDAL.update).toHaveBeenCalledWith(
        { caId: CA_ID },
        expect.objectContaining({ parentCaId: undefined }),
        expect.anything()
      );
    });

    test("refuses to renew a composite intermediate CA whose recorded parent is not composite", async ({ skip }) => {
      if (!isOpensslAvailable) skip();
      const compositeAlg = { name: COMPOSITE_CA_ALGORITHM };
      const childKeys = (await getPqcCrypto().subtle.generateKey(compositeAlg, true, [
        "sign",
        "verify"
      ])) as CryptoKeyPair;

      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
      const parentEc = await issueEcCaCertificate("classical-parent");
      const childNotAfter = new Date(nextYear.getTime() - 48 * 60 * 60 * 1000);
      const childCert = await x509.X509CertificateGenerator.create({
        serialNumber: "06",
        subject: subject("composite-intermediate"),
        issuer: parentEc.cert.subject,
        notBefore: startOfYesterday,
        notAfter: childNotAfter,
        signingKey: parentEc.key,
        publicKey: await getPqcCrypto().subtle.exportKey("spki", childKeys.publicKey),
        signingAlgorithm: signing,
        extensions: caExtensions
      });

      const childPkcs8 = Buffer.from(await getPqcCrypto().subtle.exportKey("pkcs8", childKeys.privateKey));
      const parentPkcs8 = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", parentEc.key));
      const intermediateRow = {
        id: CA_ID,
        name: "composite-intermediate",
        projectId: PROJECT_ID,
        status: CaStatus.ACTIVE,
        internalCa: {
          id: "internal-1",
          type: InternalCaType.INTERMEDIATE,
          keyAlgorithm: COMPOSITE_CA_ALGORITHM,
          dn: subject("composite-intermediate"),
          parentCaId: "classical-parent-id",
          activeCaCertId: "child-cert-1"
        }
      };
      const parentRow = {
        id: "classical-parent-id",
        name: "classical-parent",
        projectId: PROJECT_ID,
        status: CaStatus.ACTIVE,
        internalCa: {
          id: "internal-parent-1",
          type: InternalCaType.ROOT,
          keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
          dn: subject("classical-parent"),
          activeCaCertId: "parent-cert-1"
        }
      };

      const { service, internalCertificateAuthorityDAL } = buildService({
        pkiPqc: true,
        extraDeps: {
          certificateAuthorityDAL: {
            findByIdWithAssociatedCa: vi.fn(async (id: string) => (id === CA_ID ? intermediateRow : parentRow))
          },
          certificateAuthorityCertDAL: {
            findById: vi.fn(async (id: string) =>
              id === "child-cert-1"
                ? { id, version: 1, encryptedCertificate: Buffer.from(childCert.rawData) }
                : {
                    id,
                    version: 1,
                    encryptedCertificate: Buffer.from(parentEc.cert.rawData),
                    encryptedCertificateChain: Buffer.alloc(0)
                  }
            ),
            create: vi.fn(async () => ({ id: "renewed-cert-2" }))
          },
          certificateAuthoritySecretDAL: {
            findOne: vi.fn(async ({ caId: targetCaId }: { caId: string }) => ({
              id: `ca-secret-${targetCaId}`,
              encryptedPrivateKey: targetCaId === CA_ID ? childPkcs8 : parentPkcs8
            }))
          },
          kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn(async () => "kms-1") },
          kmsKeyService: {
            encryptWithKmsKey: vi.fn(async () => async ({ plainText }: { plainText: Buffer }) => ({
              cipherTextBlob: plainText
            })),
            decryptWithKmsKey: vi.fn(
              async () =>
                async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
                  cipherTextBlob
            )
          }
        }
      });

      await expect(
        service.renewCaCert({
          isInternal: true,
          caId: CA_ID,
          notAfter: new Date(nextYear.getTime() - 24 * 60 * 60 * 1000).toISOString()
        })
      ).rejects.toThrow("Only a composite certificate authority can issue");
      expect(internalCertificateAuthorityDAL.update).not.toHaveBeenCalled();
    });
  });

  describe("renewing an intermediate CA", () => {
    test("renews an intermediate CA whose parent is a root with an empty chain", async () => {
      const parentEc = await issueEcCaCertificate("root-parent");
      const childKeys = (await webcrypto.subtle.generateKey(ecdsa, true, ["sign", "verify"])) as CryptoKeyPair;
      const childNotAfter = new Date(nextYear.getTime() - 48 * 60 * 60 * 1000);
      const childCert = await x509.X509CertificateGenerator.create({
        serialNumber: "07",
        subject: subject("classical-intermediate"),
        issuer: parentEc.cert.subject,
        notBefore: startOfYesterday,
        notAfter: childNotAfter,
        signingKey: parentEc.key,
        publicKey: childKeys.publicKey,
        signingAlgorithm: signing,
        extensions: caExtensions
      });

      const childPkcs8 = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", childKeys.privateKey));
      const parentPkcs8 = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", parentEc.key));
      const intermediateRow = {
        id: CA_ID,
        name: "classical-intermediate",
        projectId: PROJECT_ID,
        status: CaStatus.ACTIVE,
        internalCa: {
          id: "internal-1",
          type: InternalCaType.INTERMEDIATE,
          keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
          dn: subject("classical-intermediate"),
          parentCaId: "root-parent-id",
          activeCaCertId: "child-cert-1",
          crlValidityDays: STORED_CRL_VALIDITY_DAYS,
          crlDistributionPointUrls: []
        }
      };
      const parentRow = {
        id: "root-parent-id",
        name: "root-parent",
        projectId: PROJECT_ID,
        status: CaStatus.ACTIVE,
        internalCa: {
          id: "internal-parent-1",
          type: InternalCaType.ROOT,
          keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
          dn: subject("root-parent"),
          activeCaCertId: "parent-cert-1"
        }
      };
      const renewedCaUpdate = vi.fn(async () => []);
      const createCaCert = vi.fn(async () => ({ id: "renewed-cert-2" }));

      const { service } = buildService({
        extraDeps: {
          certificateAuthorityDAL: {
            findByIdWithAssociatedCa: vi.fn(async (id: string) => (id === CA_ID ? intermediateRow : parentRow)),
            findById: vi.fn(async (id: string) => (id === CA_ID ? intermediateRow : parentRow))
          },
          internalCertificateAuthorityDAL: {
            transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb({})),
            update: renewedCaUpdate
          },
          certificateAuthorityCertDAL: {
            findById: vi.fn(async (id: string) =>
              id === "child-cert-1"
                ? { id, caId: CA_ID, version: 1, encryptedCertificate: Buffer.from(childCert.rawData) }
                : {
                    id,
                    caId: "root-parent-id",
                    version: 1,
                    encryptedCertificate: Buffer.from(parentEc.cert.rawData),
                    encryptedCertificateChain: Buffer.alloc(0)
                  }
            ),
            create: createCaCert
          },
          certificateAuthoritySecretDAL: {
            findOne: vi.fn(async ({ caId: targetCaId }: { caId: string }) => ({
              id: `ca-secret-${targetCaId}`,
              encryptedPrivateKey: targetCaId === CA_ID ? childPkcs8 : parentPkcs8
            }))
          },
          kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn(async () => "kms-1") },
          kmsKeyService: {
            encryptWithKmsKey: vi.fn(async () => async ({ plainText }: { plainText: Buffer }) => ({
              cipherTextBlob: plainText
            })),
            decryptWithKmsKey: vi.fn(
              async () =>
                async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
                  cipherTextBlob
            )
          }
        }
      });

      const result = await service.renewCaCert({
        isInternal: true,
        caId: CA_ID,
        notAfter: new Date(nextYear.getTime() - 24 * 60 * 60 * 1000).toISOString()
      });

      expect(result.certificateChain).toBe(parentEc.cert.toString("pem"));
      expect(createCaCert).toHaveBeenCalledTimes(1);
      expect(renewedCaUpdate).toHaveBeenCalledWith(
        { caId: CA_ID },
        expect.objectContaining({ activeCaCertId: "renewed-cert-2" }),
        expect.anything()
      );
    });
  });

  describe("signing a CSR", () => {
    let isOpensslAvailable = false;

    beforeAll(async () => {
      isOpensslAvailable = await verifyPqcOpenSSLAvailability();
      if (isOpensslAvailable) await initializePqcSupport();
    });

    afterAll(() => {
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    });

    test("refuses a composite CSR on a classical CA", async ({ skip }) => {
      if (!isOpensslAvailable) skip();
      const alg = { name: COMPOSITE_CA_ALGORITHM };
      const keys = (await getPqcCrypto().subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
      const csr = await x509.Pkcs10CertificateRequestGenerator.create({
        name: "CN=web.example.com",
        keys,
        signingAlgorithm: alg
      });
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
      const caCert = await issueEcCaCertificate("classical-ca");
      const { service } = buildService({
        internalCa: {
          keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
          activeCaCertId: "ca-cert-1"
        },
        extraDeps: {
          certificateAuthorityCertDAL: { findById: vi.fn(async () => ({ encryptedCertificate: Buffer.from("x") })) },
          kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn(async () => "kms-1") },
          kmsKeyService: { decryptWithKmsKey: vi.fn(async () => async () => Buffer.from(caCert.cert.rawData)) }
        }
      });

      const result = service.signCertFromCa({
        isInternal: true,
        caId: CA_ID,
        csr: csr.toString("pem")
      } as never);

      await expect(result).rejects.toBeInstanceOf(BadRequestError);
      await expect(result).rejects.toThrow("composite");
    });
  });

  describe("per-resource access on generateIntermediateCaCertificate", () => {
    test("refuses with an actionable error naming the parent CA when caller lacks Edit on parent CA", async () => {
      const parentId = "parent-ca-1";
      const interId = "inter-ca-1";
      const { service } = buildService({
        extraDeps: {
          certificateAuthorityDAL: {
            primaryNode: vi.fn(() => ({})),
            findByIdWithAssociatedCa: vi.fn(async (id: string) =>
              id === interId
                ? { id: interId, projectId: "project-1", name: "team-inter-ca", internalCa: { id: "ica-1" } }
                : { id: parentId, projectId: "project-1", name: "corp-root-ca", internalCa: { id: "ica-2" } }
            )
          },
          projectDAL: { findById: vi.fn(async () => ({ id: "project-1", orgId: "org-1" })) },
          pkiResourcePermissionService: {
            getResourcePermission: vi.fn(async ({ resourceId }: { resourceId: string }) => ({
              can: () => resourceId === interId,
              assert: vi.fn()
            }))
          }
        }
      });

      await expect(
        service.generateIntermediateCaCertificate({
          caId: interId,
          parentCaId: parentId,
          notBefore: "2026-01-01",
          notAfter: "2030-01-01",
          actor: { org: { id: "org-1" }, principal: { type: "user", id: "u1" } } as never
        })
      ).rejects.toThrow(PermissionDeniedError);

      await expect(
        service.generateIntermediateCaCertificate({
          caId: interId,
          parentCaId: parentId,
          notBefore: "2026-01-01",
          notAfter: "2030-01-01",
          actor: { org: { id: "org-1" }, principal: { type: "user", id: "u1" } } as never
        })
      ).rejects.toThrow("corp-root-ca");
    });
  });
});

describe("signing a new intermediate CA right after it is created", () => {
  const intermediate = {
    type: InternalCaType.INTERMEDIATE,
    keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
    dn: "CN=intermediate",
    parentCaId: null,
    activeCaCertId: null
  };

  test("reads the new CA and its key from the primary", async () => {
    const findOne = vi.fn(async () => undefined);
    const { service, findByIdWithAssociatedCa } = buildService({
      internalCa: intermediate,
      extraDeps: { certificateAuthoritySecretDAL: { findOne } }
    });

    await service
      .generateIntermediateCaCertificate({
        caId: CA_ID,
        parentCaId: CA_ID,
        notBefore: new Date().toISOString(),
        notAfter: new Date(Date.now() + 86_400_000).toISOString(),
        actor: { org: { id: "org-1" } } as never
      })
      .catch(() => undefined);

    expect(findByIdWithAssociatedCa).toHaveBeenNthCalledWith(1, CA_ID, PRIMARY);
    expect(findByIdWithAssociatedCa).toHaveBeenNthCalledWith(2, CA_ID, PRIMARY);
    expect(findOne).toHaveBeenCalledWith({ caId: CA_ID }, PRIMARY);
  });

  test("signing it reads the parent and the parent's certificate from the primary", async () => {
    const findById = vi.fn(async () => undefined);
    const { service, findByIdWithAssociatedCa } = buildService({
      internalCa: { ...intermediate, activeCaCertId: "ca-cert-1" },
      extraDeps: { certificateAuthorityCertDAL: { findById } }
    });

    await service
      .signIntermediate({
        isInternal: true,
        caId: CA_ID,
        csr: "not a csr",
        notAfter: new Date(Date.now() + 86_400_000).toISOString(),
        maxPathLength: -1,
        readFrom: ReadFrom.Primary
      })
      .catch(() => undefined);

    expect(findByIdWithAssociatedCa).toHaveBeenNthCalledWith(1, CA_ID, PRIMARY);
    expect(findById).toHaveBeenCalledWith("ca-cert-1", PRIMARY);
  });

  const buildParentPreflight = async (
    parentPathLength?: number,
    crossSignedMaxPathLength?: number,
    extraDeps: Record<string, unknown> = {}
  ) => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    const parentNotAfter = new Date(Date.now() + 2 * 86_400_000);
    const parentCert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name: "CN=parent-ca",
      notBefore: new Date(Date.now() - 86_400_000),
      notAfter: parentNotAfter,
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      extensions: [new x509.BasicConstraintsExtension(true, parentPathLength, true)]
    });
    const { service } = buildService({
      internalCa: {
        ...intermediate,
        type: InternalCaType.ROOT,
        activeCaCertId: "ca-cert-1",
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256
      },
      extraDeps: {
        certificateAuthorityCertDAL: {
          findById: vi.fn(async () => ({ id: "ca-cert-1", encryptedCertificate: Buffer.from(parentCert.rawData) })),
          transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb({}))
        },
        certificateAuthorityCrossSignedCertDAL: {
          lockCaHierarchyAndFindUnexpired: vi.fn(async () =>
            crossSignedMaxPathLength === undefined
              ? []
              : [{ maxPathLength: crossSignedMaxPathLength, depth: 0, caName: "parent-ca" }]
          )
        },
        kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn(async () => "kms-1") },
        kmsKeyService: {
          decryptWithKmsKey: vi.fn(
            async () =>
              async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
                cipherTextBlob
          )
        },
        ...extraDeps
      }
    });
    const preflight = {
      parentCaId: CA_ID,
      projectId: PROJECT_ID,
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 as string,
      notAfter: new Date(parentNotAfter.getTime() - 86_400_000).toISOString(),
      maxPathLength: -1,
      actor: { org: { id: "org-1" } } as never
    };
    return { service, parentNotAfter, preflight };
  };

  test("refuses before creating it a child whose parent the caller has no role on, whatever their Product role", async () => {
    const getResourcePermission = vi.fn(async () => ({ can: () => false, assert: vi.fn() }));
    const { service, preflight } = await buildParentPreflight(undefined, undefined, {
      pkiResourcePermissionService: { getResourcePermission }
    });

    await expect(service.assertParentCanSignIntermediate(preflight)).rejects.toThrow(
      "You need Admin or Operator access on parent certificate authority"
    );
    expect(getResourcePermission).toHaveBeenCalledWith(expect.objectContaining({ resourceId: CA_ID }), {
      readFrom: ReadFrom.Primary
    });
  });

  test("refuses before creating it a child whose notAfter is after its parent's", async () => {
    const { service, parentNotAfter, preflight } = await buildParentPreflight();

    await expect(service.assertParentCanSignIntermediate(preflight)).resolves.toBeUndefined();
    await expect(
      service.assertParentCanSignIntermediate({
        ...preflight,
        notAfter: new Date(parentNotAfter.getTime() + 86_400_000).toISOString()
      })
    ).rejects.toThrow("is after the CA certificate's notAfter");
  });

  test("refuses before creating it a child whose path length its parent can't allow", async () => {
    const { service, preflight } = await buildParentPreflight(1);

    await expect(service.assertParentCanSignIntermediate({ ...preflight, maxPathLength: 0 })).resolves.toBeUndefined();
    await expect(service.assertParentCanSignIntermediate(preflight)).rejects.toThrow(
      "The requested maxPathLength (-1) must be less than the path length"
    );

    const { service: pathLengthZeroService, preflight: pathLengthZeroPreflight } = await buildParentPreflight(0);
    await expect(
      pathLengthZeroService.assertParentCanSignIntermediate({ ...pathLengthZeroPreflight, maxPathLength: 0 })
    ).rejects.toThrow("has a path length of 0");
  });

  test("refuses before creating it a child under a parent whose cross-signed certificate allows no CA below it", async () => {
    const { service, preflight } = await buildParentPreflight(undefined, 0);

    await expect(service.assertParentCanSignIntermediate(preflight)).rejects.toThrow(
      "The cross-signed certificate of CA 'parent-ca' doesn't allow another CA level below it"
    );

    const { service: allowingService, preflight: allowingPreflight } = await buildParentPreflight(undefined, 1);
    await expect(allowingService.assertParentCanSignIntermediate(allowingPreflight)).resolves.toBeUndefined();
  });

  test("refuses before creating it a child whose parent is outside the child's Certificate Manager", async () => {
    const { service, preflight } = await buildParentPreflight();

    await expect(service.assertParentCanSignIntermediate({ ...preflight, projectId: "project-2" })).rejects.toThrow(
      `Certificate authority with ID '${CA_ID}' not found`
    );
  });

  test("refuses before creating it a composite child under a parent that is not composite", async () => {
    const { service, preflight } = await buildParentPreflight();

    await expect(
      service.assertParentCanSignIntermediate({
        ...preflight,
        keyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512
      })
    ).rejects.toThrow("Only a composite certificate authority can issue");
  });

  test("installing its certificate reads the CA from the primary when asked to", async () => {
    const { service, findByIdWithAssociatedCa } = buildService({ internalCa: intermediate });

    await service
      .importCertToCa({
        isInternal: true,
        caId: CA_ID,
        certificate: "not a certificate",
        certificateChain: "",
        readFrom: ReadFrom.Primary
      })
      .catch(() => undefined);

    expect(findByIdWithAssociatedCa).toHaveBeenNthCalledWith(1, CA_ID, PRIMARY);
  });

  test("replacing its certificate reads the current one from the primary when asked to", async () => {
    const findById = vi.fn(async () => undefined);
    const { service } = buildService({
      internalCa: { ...intermediate, activeCaCertId: "ca-cert-1" },
      extraDeps: { certificateAuthorityCertDAL: { findById } }
    });

    await service
      .importCertToCa({
        isInternal: true,
        caId: CA_ID,
        certificate: "not a certificate",
        certificateChain: "",
        readFrom: ReadFrom.Primary
      })
      .catch(() => undefined);

    expect(findById).toHaveBeenCalledWith("ca-cert-1", PRIMARY);
  });
});
