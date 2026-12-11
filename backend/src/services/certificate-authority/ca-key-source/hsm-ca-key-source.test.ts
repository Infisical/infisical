import { execFileSync } from "node:child_process";
import nodeCrypto, { webcrypto } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as x509 from "@peculiar/x509";

import { crypto } from "@app/lib/crypto/cryptography";
import { initializePqcSupport } from "@app/lib/crypto/pqc";
import {
  opensslDerivePublicKey,
  opensslGenpkey,
  opensslSign,
  verifyPqcOpenSSLAvailability
} from "@app/lib/crypto/pqc/pqc-openssl";
import { BadRequestError, InternalServerError, NotFoundError } from "@app/lib/errors";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { hsmCaKeySourceFactory } from "./hsm-ca-key-source";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const PQC_OPENSSL_BIN = process.env.PQC_OPENSSL_BIN_PATH || "/opt/openssl-pqc/bin/openssl";
const PQC_OPENSSL_LIB = process.env.PQC_OPENSSL_LIB_PATH || "/opt/openssl-pqc/lib64:/opt/openssl-pqc/lib";

const runPqcOpenssl = (args: (dir: string) => string[], files: Record<string, Buffer | string>) => {
  const dir = mkdtempSync(join(tmpdir(), "hsm-ca-"));
  try {
    Object.entries(files).forEach(([name, content]) => writeFileSync(join(dir, name), content));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OPENSSL_")));
    return execFileSync(PQC_OPENSSL_BIN, args(dir), {
      env: { ...env, LD_LIBRARY_PATH: [PQC_OPENSSL_LIB, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

type TSignCall = { mechanism: string; isDigest: boolean; data: Buffer };

const fakeMlDsaHsm = async (algorithm: string) => {
  const privateKeyDer = await opensslGenpkey(algorithm);
  const publicKeySpkiDer = await opensslDerivePublicKey(privateKeyDer);
  const generateCalls: Record<string, unknown>[] = [];
  const signCalls: TSignCall[] = [];
  const hsmConnectorService = {
    assertAttachPermission: vi.fn(),
    generateKeyPair: vi.fn(async (args: Record<string, unknown>) => {
      generateCalls.push(args);
      return { keyLabel: "ca-root-abcde", keyId: "0a0b", publicKeySpkiDer };
    }),
    sign: vi.fn(async ({ mechanism, isDigest, data }: TSignCall) => {
      signCalls.push({ mechanism, isDigest, data });
      return opensslSign(privateKeyDer, data);
    })
  };
  return { hsmConnectorService, generateCalls, signCalls };
};

type TGenerateArgs = { keyLabel: string; keyAlgorithm: string; requiresMlDsaContext?: boolean };
type TCompositeSignArgs = { keyLabel: string; mechanism: string; data: Buffer; context?: string };

const fakeCompositeHsm = async () => {
  const mlDsaPrivateKeyDer = await opensslGenpkey("ML-DSA-65");
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const mlDsaPublicKeySpki = await opensslDerivePublicKey(mlDsaPrivateKeyDer);
  const classicalPublicKeySpki = publicKey.export({ format: "der", type: "spki" });
  const generateCalls: TGenerateArgs[] = [];
  const signCalls: Omit<TCompositeSignArgs, "data">[] = [];
  const hsmConnectorService = {
    assertAttachPermission: vi.fn(),
    generateKeyPair: vi.fn(async (args: TGenerateArgs) => {
      generateCalls.push(args);
      const isMlDsa = args.keyAlgorithm.startsWith("ML_DSA");
      return {
        keyLabel: args.keyLabel,
        keyId: isMlDsa ? "0a" : "0b",
        publicKeySpkiDer: isMlDsa ? mlDsaPublicKeySpki : classicalPublicKeySpki
      };
    }),
    sign: vi.fn(async ({ keyLabel, mechanism, data, context }: TCompositeSignArgs) => {
      signCalls.push({ keyLabel, mechanism, context });
      return mechanism === "CKM_ML_DSA"
        ? opensslSign(mlDsaPrivateKeyDer, data, context)
        : nodeCrypto.sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" });
    })
  };
  return { hsmConnectorService, generateCalls, signCalls };
};

describe("HSM CA key source", () => {
  let isOpensslAvailable = false;

  beforeAll(async () => {
    await crypto.initialize(async () => null);
    isOpensslAvailable = await verifyPqcOpenSSLAvailability();
  });

  test("explains an ML-DSA key the Gateway or HSM cannot create", async () => {
    const provider = hsmCaKeySourceFactory({
      hsmConnectorService: {
        generateKeyPair: vi.fn(async () => {
          throw new BadRequestError({
            message: "PKCS#11 request failed (mechanism_invalid): Mechanism not supported by this HSM"
          });
        })
      } as never,
      hsmConnectorDAL: { findById: vi.fn() } as never
    });

    await expect(
      provider.createKey({
        projectId: "project",
        caName: "root",
        keyAlgorithm: CertKeyAlgorithm.ML_DSA_44,
        input: { hsmConnectorId: "connector" }
      })
    ).rejects.toThrow(/slot does not support ML-DSA-44 keys/);
  });

  test("names the ML-DSA key left on the HSM when the classical half of a composite key fails", async () => {
    const provider = hsmCaKeySourceFactory({
      hsmConnectorService: {
        generateKeyPair: vi.fn(async (args: TGenerateArgs) => {
          if (args.keyAlgorithm.startsWith("ML_DSA")) {
            return { keyLabel: args.keyLabel, keyId: "0a", publicKeySpkiDer: Buffer.alloc(0) };
          }
          throw new BadRequestError({ message: "The HSM refused the ECDSA key." });
        })
      } as never,
      hsmConnectorDAL: { findById: vi.fn() } as never
    });

    await expect(
      provider.createKey({
        projectId: "project",
        caName: "root",
        keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
        input: { hsmConnectorId: "connector" }
      })
    ).rejects.toThrow(
      /The HSM refused the ECDSA key\. .*label 'ca-root-\w+-pq'\. Delete that key on the HSM, and also any key with the label 'ca-root-\w+' if the HSM created it/
    );
  });

  test("names the classical key with the HSM Connector's key name prefix in the cleanup instruction", async () => {
    const provider = hsmCaKeySourceFactory({
      hsmConnectorService: {
        generateKeyPair: vi.fn(async (args: TGenerateArgs) => {
          if (args.keyAlgorithm.startsWith("ML_DSA")) {
            return { keyLabel: `team-a-${args.keyLabel}`, keyId: "0a", publicKeySpkiDer: Buffer.alloc(0) };
          }
          throw new BadRequestError({ message: "The HSM refused the ECDSA key." });
        })
      } as never,
      hsmConnectorDAL: { findById: vi.fn() } as never
    });

    await expect(
      provider.createKey({
        projectId: "project",
        caName: "root",
        keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
        input: { hsmConnectorId: "connector" }
      })
    ).rejects.toThrow(
      /label 'team-a-ca-root-\w+-pq'\. Delete that key on the HSM, and also any key with the label 'team-a-ca-root-\w+' if/
    );
  });

  test("keeps a missing connector a not-found error with the cleanup instruction", async () => {
    const provider = hsmCaKeySourceFactory({
      hsmConnectorService: {
        generateKeyPair: vi.fn(async (args: TGenerateArgs) => {
          if (args.keyAlgorithm.startsWith("ML_DSA")) {
            return { keyLabel: args.keyLabel, keyId: "0a", publicKeySpkiDer: Buffer.alloc(0) };
          }
          throw new NotFoundError({ message: "HSM Connector not found." });
        })
      } as never,
      hsmConnectorDAL: { findById: vi.fn() } as never
    });

    const failure = provider.createKey({
      projectId: "project",
      caName: "root",
      keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
      input: { hsmConnectorId: "connector" }
    });
    await expect(failure).rejects.toBeInstanceOf(NotFoundError);
    await expect(failure).rejects.toThrow(/HSM Connector not found\. .*Delete that key on the HSM/);
  });

  test("keeps the cleanup instruction when the classical half fails with an internal error", async () => {
    const provider = hsmCaKeySourceFactory({
      hsmConnectorService: {
        generateKeyPair: vi.fn(async (args: TGenerateArgs) => {
          if (args.keyAlgorithm.startsWith("ML_DSA")) {
            return { keyLabel: args.keyLabel, keyId: "0a", publicKeySpkiDer: Buffer.alloc(0) };
          }
          throw new TypeError("connection reset");
        })
      } as never,
      hsmConnectorDAL: { findById: vi.fn() } as never
    });

    const failure = provider.createKey({
      projectId: "project",
      caName: "root",
      keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
      input: { hsmConnectorId: "connector" }
    });
    await expect(failure).rejects.toBeInstanceOf(InternalServerError);
    await expect(failure).rejects.toThrow(/couldn't create the classical half.*Delete that key on the HSM/);
  });

  test("ML-DSA certificates signed through the HSM with CKM_ML_DSA verify against the HSM public key", async ({
    skip
  }) => {
    if (!isOpensslAvailable) skip();
    await initializePqcSupport();
    try {
      const { hsmConnectorService, generateCalls, signCalls } = await fakeMlDsaHsm("ML-DSA-65");
      const provider = hsmCaKeySourceFactory({
        hsmConnectorService: hsmConnectorService as never,
        hsmConnectorDAL: { findById: vi.fn() } as never
      });

      const reference = await provider.createKey({
        projectId: "project",
        caName: "root",
        keyAlgorithm: CertKeyAlgorithm.ML_DSA_65,
        input: { hsmConnectorId: "connector" }
      });
      const signer = await provider.buildSigner({
        projectId: "project",
        keyAlgorithm: CertKeyAlgorithm.ML_DSA_65,
        reference
      });
      const certificate = await signer.createCertificate({
        subject: "CN=Root CA",
        issuer: "CN=Root CA",
        serialNumber: "01",
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 86_400_000),
        publicKey: signer.caPublicKey
      });

      expect(generateCalls[0]).toMatchObject({ keyAlgorithm: "ML_DSA_65" });
      expect(signCalls[0]).toMatchObject({ mechanism: "CKM_ML_DSA", isDigest: false });
      const verified = runPqcOpenssl(
        (dir) => ["verify", "-check_ss_sig", "-CAfile", join(dir, "cert.pem"), join(dir, "cert.pem")],
        { "cert.pem": certificate.toString("pem") }
      ).toString();
      expect(verified).toContain("OK");
    } finally {
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    }
  });

  test("a composite CA keeps an ML-DSA key and an ECDSA key on the HSM and signs with both", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    await initializePqcSupport();
    try {
      const { hsmConnectorService, generateCalls, signCalls } = await fakeCompositeHsm();
      const provider = hsmCaKeySourceFactory({
        hsmConnectorService: hsmConnectorService as never,
        hsmConnectorDAL: { findById: vi.fn() } as never
      });
      const keyAlgorithm = CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512;

      const reference = await provider.createKey({
        projectId: "project",
        caName: "root",
        keyAlgorithm,
        input: { hsmConnectorId: "connector" }
      });
      const signer = await provider.buildSigner({ projectId: "project", keyAlgorithm, reference });
      const certificate = await signer.createCertificate({
        subject: "CN=Root CA",
        issuer: "CN=Root CA",
        serialNumber: "01",
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 86_400_000),
        publicKey: signer.caPublicKey
      });

      expect(generateCalls.map(({ keyAlgorithm: hsmAlgorithm }) => hsmAlgorithm)).toEqual(["ML_DSA_65", "ECC_P256"]);
      expect(generateCalls.every(({ requiresMlDsaContext }) => requiresMlDsaContext === true)).toBe(true);
      expect(reference.postQuantumExternalKeyId).toBe(`${reference.externalKeyId}-pq`);
      expect(reference).toMatchObject({ hsmKeyId: "0b", postQuantumHsmKeyId: "0a" });
      expect(signCalls).toEqual(
        expect.arrayContaining([
          {
            keyLabel: reference.postQuantumExternalKeyId,
            mechanism: "CKM_ML_DSA",
            context: "COMPSIG-MLDSA65-ECDSA-P256-SHA512"
          },
          { keyLabel: reference.externalKeyId, mechanism: "CKM_ECDSA_SHA256", context: undefined }
        ])
      );
      expect(await certificate.verify({ publicKey: signer.caPublicKey, signatureOnly: true })).toBe(true);
    } finally {
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    }
  });
});
