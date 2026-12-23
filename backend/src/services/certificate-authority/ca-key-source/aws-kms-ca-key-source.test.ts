import { execFileSync } from "node:child_process";
import nodeCrypto, { KeyObject, webcrypto } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CreateAliasCommand,
  CreateAliasCommandInput,
  CreateKeyCommand,
  GetPublicKeyCommand,
  KMSClient,
  ScheduleKeyDeletionCommand,
  SignCommand
} from "@aws-sdk/client-kms";
import { AsnConvert } from "@peculiar/asn1-schema";
import { Certificate } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";

import { ProjectType } from "@app/db/schemas";
import { AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { TPlanFeatures } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { crypto } from "@app/lib/crypto/cryptography";
import { initializePqcSupport } from "@app/lib/crypto/pqc";
import { opensslDerivePublicKey, opensslGenpkey, verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { SigningAlgorithm } from "@app/lib/crypto/sign/types";
import { wrapRsaPkcs1DigestInfo } from "@app/lib/csr/pkcs11-algorithm-map";
import { BadRequestError } from "@app/lib/errors";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";
import { CertKeySource } from "@app/services/signer/signer-enums";

import { awsKmsCaKeySourceFactory } from "./aws-kms-ca-key-source";
import { caKeySourceServiceFactory } from "./ca-key-source-service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

// AwsClient.getConfig, called with the client's connection and instance config service ahead of its own arguments
const getAwsConfig = vi.hoisted(() =>
  vi.fn(async (_connection: unknown, _instanceConfigService: unknown, region: unknown) => ({
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    region
  }))
);
vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  AwsClient: class {
    constructor(
      private readonly connection: unknown,
      private readonly instanceConfigService: unknown
    ) {}

    getConfig(region?: unknown) {
      return getAwsConfig(this.connection, this.instanceConfigService, region);
    }
  }
}));

const KEY_ARN = "arn:aws:kms:us-east-1:111122223333:key/0b7fd7dd-bac6-4ef2-8790-7413567cad8c";

type TSignInput = { Message: Uint8Array; MessageType: string; SigningAlgorithm: string };

const PQC_OPENSSL_BIN = process.env.PQC_OPENSSL_BIN_PATH || "/opt/openssl-pqc/bin/openssl";
const PQC_OPENSSL_LIB = process.env.PQC_OPENSSL_LIB_PATH || "/opt/openssl-pqc/lib64:/opt/openssl-pqc/lib";

const opensslPkeySign = (privateKeyDer: Buffer, input: Buffer, pkeyOpts: string[] = []) => {
  const dir = mkdtempSync(join(tmpdir(), "kms-fake-"));
  try {
    writeFileSync(join(dir, "key.der"), privateKeyDer);
    writeFileSync(join(dir, "input.bin"), input);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OPENSSL_")));
    return execFileSync(
      PQC_OPENSSL_BIN,
      [
        "pkeyutl",
        "-sign",
        "-inkey",
        join(dir, "key.der"),
        "-keyform",
        "DER",
        "-in",
        join(dir, "input.bin"),
        ...pkeyOpts.flatMap((opt) => ["-pkeyopt", opt])
      ],
      { env: { ...env, LD_LIBRARY_PATH: [PQC_OPENSSL_LIB, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") } }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const fakeKms = ({ publicKeySpki, sign }: { publicKeySpki: Buffer; sign: (input: TSignInput) => Buffer }) => {
  const signCalls: TSignInput[] = [];
  const createCalls: Record<string, unknown>[] = [];
  const aliasCalls: CreateAliasCommandInput[] = [];

  const send = async (command: unknown) => {
    if (command instanceof CreateKeyCommand) {
      createCalls.push(command.input as Record<string, unknown>);
      return { KeyMetadata: { Arn: KEY_ARN } };
    }
    if (command instanceof GetPublicKeyCommand) {
      return { PublicKey: publicKeySpki };
    }
    if (command instanceof CreateAliasCommand) {
      aliasCalls.push(command.input);
      return {};
    }
    if (command instanceof SignCommand) {
      const input = command.input as TSignInput;
      signCalls.push(input);
      return { Signature: sign(input) };
    }
    throw new Error("unexpected KMS command");
  };
  vi.spyOn(KMSClient.prototype, "send").mockImplementation(send as never);

  return { signCalls, createCalls, aliasCalls, publicKeySpki };
};

const spkiOf = (publicKey: KeyObject) => publicKey.export({ format: "der", type: "spki" });

const rsaKms = () => {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return fakeKms({
    publicKeySpki: spkiOf(publicKey),
    sign: (input) =>
      nodeCrypto.privateEncrypt(
        { key: privateKey, padding: nodeCrypto.constants.RSA_PKCS1_PADDING },
        wrapRsaPkcs1DigestInfo(input.SigningAlgorithm as SigningAlgorithm, Buffer.from(input.Message))
      )
  });
};

const ecdsaKms = (namedCurve: string) => {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("ec", { namedCurve });
  const privateKeyDer = privateKey.export({ format: "der", type: "pkcs8" });
  return fakeKms({
    publicKeySpki: spkiOf(publicKey),
    sign: (input) => opensslPkeySign(privateKeyDer, Buffer.from(input.Message))
  });
};

const mlDsaKms = async (algorithm: string) => {
  const privateKeyDer = await opensslGenpkey(algorithm);
  return fakeKms({
    publicKeySpki: await opensslDerivePublicKey(privateKeyDer),
    sign: (input) => opensslPkeySign(privateKeyDer, Buffer.from(input.Message), ["mu:1"])
  });
};

const COMPOSITE_ML_DSA_ARN = "arn:aws:kms:us-east-1:111122223333:key/11111111-bac6-4ef2-8790-7413567cad8c";
const COMPOSITE_CLASSICAL_ARN = "arn:aws:kms:us-east-1:111122223333:key/22222222-bac6-4ef2-8790-7413567cad8c";

const compositeKms = async ({ failClassicalCreation = false, malformedClassicalPublicKey = false } = {}) => {
  const mlDsaPrivateKeyDer = await opensslGenpkey("ML-DSA-65");
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeys: Record<string, Buffer> = {
    [COMPOSITE_ML_DSA_ARN]: await opensslDerivePublicKey(mlDsaPrivateKeyDer),
    [COMPOSITE_CLASSICAL_ARN]: malformedClassicalPublicKey ? Buffer.from("not a public key") : spkiOf(publicKey)
  };
  const createdKeySpecs: string[] = [];
  const signCalls: (TSignInput & { KeyId: string })[] = [];
  const deletedKeyIds: string[] = [];

  const send = async (command: unknown) => {
    if (command instanceof CreateKeyCommand) {
      const { KeySpec } = command.input as { KeySpec: string };
      createdKeySpecs.push(KeySpec);
      if (KeySpec !== "ML_DSA_65" && failClassicalCreation) {
        throw Object.assign(new Error("limit exceeded"), { name: "LimitExceededException" });
      }
      return { KeyMetadata: { Arn: KeySpec === "ML_DSA_65" ? COMPOSITE_ML_DSA_ARN : COMPOSITE_CLASSICAL_ARN } };
    }
    if (command instanceof GetPublicKeyCommand) return { PublicKey: publicKeys[command.input.KeyId as string] };
    if (command instanceof CreateAliasCommand) return {};
    if (command instanceof ScheduleKeyDeletionCommand) {
      deletedKeyIds.push(command.input.KeyId as string);
      return {};
    }
    if (command instanceof SignCommand) {
      const input = command.input as TSignInput & { KeyId: string };
      signCalls.push(input);
      return {
        Signature:
          input.KeyId === COMPOSITE_ML_DSA_ARN
            ? opensslPkeySign(mlDsaPrivateKeyDer, Buffer.from(input.Message), ["mu:1"])
            : nodeCrypto.sign("sha256", Buffer.from(input.Message), { key: privateKey, dsaEncoding: "der" })
      };
    }
    throw new Error("unexpected KMS command");
  };
  vi.spyOn(KMSClient.prototype, "send").mockImplementation(send as never);

  return { createdKeySpecs, signCalls, deletedKeyIds };
};

const opensslVerifySelfSigned = (certificate: x509.X509Certificate) => {
  const dir = mkdtempSync(join(tmpdir(), "kms-verify-"));
  try {
    const certPath = join(dir, "cert.pem");
    writeFileSync(certPath, certificate.toString("pem"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OPENSSL_")));
    return execFileSync(PQC_OPENSSL_BIN, ["verify", "-check_ss_sig", "-CAfile", certPath, certPath], {
      env: { ...env, LD_LIBRARY_PATH: [PQC_OPENSSL_LIB, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") }
    }).toString();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const buildDeps = (plan: Record<string, unknown> = { pkiAwsKmsSigning: true }) => ({
  connectionAccessService: {
    reveal: vi.fn(async () => ({ id: "conn", app: "aws", orgId: "org" })),
    findById: vi.fn(async () => ({ id: "conn", name: "prod-aws", app: "aws", orgId: "org" })),
    connectForProject: vi.fn()
  } as never,
  kmsDataKeyService: {} as never,
  instanceConfigService: new FakeInstanceConfigService(),
  projectDAL: { findById: vi.fn(async () => ({ id: "project", orgId: "org" })) } as never,
  licenseService: new FakeLicenseService().setPlan("org", plan as Partial<TPlanFeatures>),
  hsmConnectorService: {} as never,
  hsmConnectorDAL: {} as never,
  certificateAuthoritySecretDAL: { findOne: vi.fn() } as never
});

const createAndSignRoot = async (keyAlgorithm: CertKeyAlgorithm, signatureAlgorithm?: Algorithm) => {
  const provider = awsKmsCaKeySourceFactory(buildDeps());
  const reference = await provider.createKey({
    projectId: "project",
    caName: "root-ca",
    keyAlgorithm,
    input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
  });
  const signer = await provider.buildSigner({ projectId: "project", keyAlgorithm, reference, signatureAlgorithm });
  const certificate = await signer.createCertificate({
    subject: "CN=Root CA",
    issuer: "CN=Root CA",
    serialNumber: "01",
    notBefore: new Date(),
    notAfter: new Date(Date.now() + 86_400_000),
    publicKey: signer.caPublicKey
  });
  return { reference, signer, certificate };
};

describe("AWS KMS CA key source", () => {
  let isOpensslAvailable = false;

  beforeAll(async () => {
    await crypto.initialize(async () => null);
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    isOpensslAvailable = await verifyPqcOpenSSLAvailability();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("creates a sign/verify key and stores only its reference", async () => {
    const { createCalls, publicKeySpki } = rsaKms();

    const { reference } = await createAndSignRoot(CertKeyAlgorithm.RSA_2048);

    expect(createCalls[0]).toMatchObject({ KeySpec: "RSA_2048", KeyUsage: "SIGN_VERIFY" });
    expect(reference).toEqual({ appConnectionId: "conn", externalKeyId: KEY_ARN, publicKeySpki });
    expect(getAwsConfig).toHaveBeenCalledWith(
      expect.objectContaining({ projectType: ProjectType.CertificateManager }),
      expect.anything(),
      AWSRegion.US_EAST_1
    );
  });

  test("RSA certificates and CRLs signed through KMS verify against the KMS public key", async () => {
    const { signCalls } = rsaKms();

    const { signer, certificate } = await createAndSignRoot(CertKeyAlgorithm.RSA_2048);
    const crl = await signer.createCrl({ issuer: "CN=Root CA", thisUpdate: new Date(), entries: [] });

    expect(await certificate.verify({ publicKey: signer.caPublicKey, signatureOnly: true })).toBe(true);
    expect(await crl.verify({ publicKey: signer.caPublicKey })).toBe(true);
    expect(signCalls.every((call) => call.MessageType === "DIGEST")).toBe(true);
    expect(signCalls[0].SigningAlgorithm).toBe("RSASSA_PKCS1_V1_5_SHA_256");
  });

  test("RSA honours a SHA-384 signature algorithm override", async () => {
    const { signCalls } = rsaKms();

    const { certificate } = await createAndSignRoot(CertKeyAlgorithm.RSA_2048, {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-384"
    } as Algorithm);

    expect(signCalls[0].SigningAlgorithm).toBe("RSASSA_PKCS1_V1_5_SHA_384");
    expect(certificate.signatureAlgorithm).toMatchObject({ hash: { name: "SHA-384" } });
    expect(await certificate.verify({ signatureOnly: true })).toBe(true);
  });

  test("ECDSA certificates and CRLs signed through KMS verify against the KMS public key", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    const { signCalls } = ecdsaKms("P-384");

    const { signer, certificate } = await createAndSignRoot(CertKeyAlgorithm.ECDSA_P384);
    const crl = await signer.createCrl({ issuer: "CN=Root CA", thisUpdate: new Date(), entries: [] });

    const tbs = Buffer.from(AsnConvert.serialize(AsnConvert.parse(certificate.rawData, Certificate).tbsCertificate));
    expect(signCalls[0].SigningAlgorithm).toBe("ECDSA_SHA_384");
    expect(Buffer.from(signCalls[0].Message as Uint8Array)).toEqual(
      nodeCrypto.createHash("sha384").update(tbs).digest()
    );
    expect(certificate.signatureAlgorithm).toMatchObject({ name: "ECDSA", hash: { name: "SHA-384" } });
    expect(await certificate.verify({ publicKey: signer.caPublicKey, signatureOnly: true })).toBe(true);
    expect(await crl.verify({ publicKey: signer.caPublicKey })).toBe(true);
  });

  test("ML-DSA certificates signed through KMS with EXTERNAL_MU verify against the KMS public key", async ({
    skip
  }) => {
    if (!isOpensslAvailable) skip();
    await initializePqcSupport();
    try {
      const { signCalls } = await mlDsaKms("ML-DSA-65");

      const { certificate } = await createAndSignRoot(CertKeyAlgorithm.ML_DSA_65);

      expect(signCalls[0]).toMatchObject({ MessageType: "EXTERNAL_MU", SigningAlgorithm: "ML_DSA_SHAKE_256" });
      expect(opensslVerifySelfSigned(certificate)).toContain("OK");
    } finally {
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    }
  });

  test("reuses one throwaway key per algorithm instead of generating one per signature", async () => {
    rsaKms();
    const generateKey = vi.spyOn(crypto.nativeCrypto.subtle, "generateKey");
    const provider = awsKmsCaKeySourceFactory(buildDeps());
    const reference = await provider.createKey({
      projectId: "project",
      caName: "root-ca",
      keyAlgorithm: CertKeyAlgorithm.RSA_2048,
      input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
    });

    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const signer = await provider.buildSigner({
        projectId: "project",
        keyAlgorithm: CertKeyAlgorithm.RSA_2048,
        reference
      });
      // eslint-disable-next-line no-await-in-loop
      const certificate = await signer.createCertificate({
        subject: "CN=Root CA",
        issuer: "CN=Root CA",
        serialNumber: `0${i + 1}`,
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 86_400_000),
        publicKey: signer.caPublicKey
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await certificate.verify({ publicKey: signer.caPublicKey, signatureOnly: true })).toBe(true);
    }

    expect(generateKey).toHaveBeenCalledTimes(1);
  });

  test("ECDSA rejects a hash AWS KMS cannot use with the curve", async () => {
    ecdsaKms("P-256");

    await expect(
      createAndSignRoot(CertKeyAlgorithm.ECDSA_P256, { name: "ECDSA", hash: "SHA-384" } as Algorithm)
    ).rejects.toThrow(BadRequestError);
  });

  test("refuses to create a key without the AWS KMS signing entitlement", async () => {
    rsaKms();
    const provider = awsKmsCaKeySourceFactory(buildDeps({ pkiAwsKmsSigning: false }));

    await expect(
      provider.createKey({
        projectId: "project",
        caName: "root-ca",
        keyAlgorithm: CertKeyAlgorithm.RSA_2048,
        input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
      })
    ).rejects.toThrow(/plan restriction/);
  });

  test("turns an AWS access denial into a readable error naming the IAM permissions", async () => {
    vi.spyOn(KMSClient.prototype, "send").mockRejectedValue(
      Object.assign(new Error("User is not authorized"), { name: "AccessDeniedException" })
    );
    const provider = awsKmsCaKeySourceFactory(buildDeps());

    await expect(
      provider.createKey({
        projectId: "project",
        caName: "root-ca",
        keyAlgorithm: CertKeyAlgorithm.RSA_2048,
        input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
      })
    ).rejects.toThrow(/kms:CreateKey/);
  });

  test("describes a key without decrypting its connection, so a KMS outage can't block reading the CA", async () => {
    // Setup
    const deps = buildDeps();
    const provider = awsKmsCaKeySourceFactory(deps);
    const keyArn = "arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab";

    // Action
    const described = await provider.describeKey({
      reference: { appConnectionId: "conn", externalKeyId: keyArn } as never
    });

    // Assert
    const access = deps.connectionAccessService as unknown as Record<"reveal" | "findById", ReturnType<typeof vi.fn>>;
    expect(described).toMatchObject({ appConnectionId: "conn", appConnectionName: "prod-aws", externalKeyId: keyArn });
    expect(access.findById).toHaveBeenCalledWith("conn");
    expect(access.reveal).not.toHaveBeenCalled();
  });

  test("refuses a connection that is not AWS without decrypting it", async () => {
    const deps = buildDeps();
    const access = deps.connectionAccessService as unknown as Record<"reveal" | "findById", ReturnType<typeof vi.fn>>;
    access.findById.mockResolvedValue({ id: "conn", name: "prod-gcp", app: "gcp", orgId: "org" });

    await expect(
      awsKmsCaKeySourceFactory(deps).createKey({
        projectId: "project",
        caName: "root-ca",
        keyAlgorithm: CertKeyAlgorithm.RSA_2048,
        input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
      })
    ).rejects.toThrow("is not an AWS connection");
    expect(access.reveal).not.toHaveBeenCalled();
  });

  test("releasing a key schedules its deletion with a 30-day window", async () => {
    const send = vi.spyOn(KMSClient.prototype, "send").mockResolvedValue({} as never);
    const provider = awsKmsCaKeySourceFactory(buildDeps());

    const release = await provider.prepareKeyRelease?.({
      reference: { appConnectionId: "conn", externalKeyId: KEY_ARN }
    });
    expect(send).not.toHaveBeenCalled();
    await release?.();

    const command = send.mock.calls[0][0] as unknown;
    expect(command).toBeInstanceOf(ScheduleKeyDeletionCommand);
    expect((command as ScheduleKeyDeletionCommand).input).toEqual({ KeyId: KEY_ARN, PendingWindowInDays: 30 });
  });

  test("releasing a key already pending deletion succeeds", async () => {
    vi.spyOn(KMSClient.prototype, "send").mockRejectedValue(
      Object.assign(new Error(`${KEY_ARN} is pending deletion.`), { name: "KMSInvalidStateException" }) as never
    );
    const provider = awsKmsCaKeySourceFactory(buildDeps());

    const release = await provider.prepareKeyRelease?.({
      reference: { appConnectionId: "conn", externalKeyId: KEY_ARN }
    });

    await expect(release?.()).resolves.toBeUndefined();
  });

  test("releasing a disabled key still fails", async () => {
    vi.spyOn(KMSClient.prototype, "send").mockRejectedValue(
      Object.assign(new Error(`${KEY_ARN} is disabled.`), { name: "KMSInvalidStateException" }) as never
    );
    const provider = awsKmsCaKeySourceFactory(buildDeps());

    const release = await provider.prepareKeyRelease?.({
      reference: { appConnectionId: "conn", externalKeyId: KEY_ARN }
    });

    await expect(release?.()).rejects.toThrow(KEY_ARN);
  });

  test("releasing a composite key retries each half and names the half AWS never scheduled for deletion", async () => {
    const throttled = Object.assign(new Error("rate exceeded"), { name: "ThrottlingException" });
    const accessDenied = Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    const scheduled: string[] = [];
    let classicalAttempts = 0;
    vi.spyOn(KMSClient.prototype, "send").mockImplementation((async (command: unknown) => {
      const keyId = (command as ScheduleKeyDeletionCommand).input.KeyId as string;
      if (keyId === COMPOSITE_CLASSICAL_ARN) {
        classicalAttempts += 1;
        if (classicalAttempts === 1) throw throttled;
      }
      if (keyId === COMPOSITE_ML_DSA_ARN) throw accessDenied;
      scheduled.push(keyId);
      return {};
    }) as never);
    const provider = awsKmsCaKeySourceFactory(buildDeps());

    const release = await provider.prepareKeyRelease?.({
      reference: {
        appConnectionId: "conn",
        externalKeyId: COMPOSITE_CLASSICAL_ARN,
        postQuantumExternalKeyId: COMPOSITE_ML_DSA_ARN
      }
    });

    const error = await release?.().then(
      () => undefined,
      (releaseError: Error) => releaseError
    );
    expect(scheduled).toEqual([COMPOSITE_CLASSICAL_ARN]);
    expect(error?.message).toContain(COMPOSITE_ML_DSA_ARN);
    expect(error?.message).not.toContain(`${COMPOSITE_CLASSICAL_ARN} (`);
  });

  test("names the new key with an alias built from the CA name", async () => {
    const { aliasCalls } = rsaKms();
    const provider = awsKmsCaKeySourceFactory(buildDeps());

    await provider.createKey({
      projectId: "project",
      caName: "root-ca",
      keyAlgorithm: CertKeyAlgorithm.RSA_2048,
      input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
    });

    expect(aliasCalls).toHaveLength(1);
    expect(aliasCalls[0].TargetKeyId).toBe(KEY_ARN);
    expect(aliasCalls[0].AliasName).toMatch(/^alias\/infisical-ca-root-ca-[a-zA-Z0-9]{5}$/);
  });

  test("still creates the key when the alias cannot be created", async () => {
    const accessDenied = Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    const { publicKeySpki } = rsaKms();
    vi.spyOn(KMSClient.prototype, "send").mockImplementation((async (command: unknown) => {
      if (command instanceof CreateKeyCommand) return { KeyMetadata: { Arn: KEY_ARN } };
      if (command instanceof GetPublicKeyCommand) return { PublicKey: publicKeySpki };
      if (command instanceof CreateAliasCommand) throw accessDenied;
      return {};
    }) as never);
    const provider = awsKmsCaKeySourceFactory(buildDeps());

    const created = await provider.createKey({
      projectId: "project",
      caName: "root-ca",
      keyAlgorithm: CertKeyAlgorithm.RSA_2048,
      input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
    });

    expect(created.externalKeyId).toBe(KEY_ARN);
  });

  test("schedules deletion of a newly created key whose public key cannot be read", async () => {
    const accessDenied = Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    const send = vi.spyOn(KMSClient.prototype, "send").mockImplementation((async (command: unknown) => {
      if (command instanceof CreateKeyCommand) return { KeyMetadata: { Arn: KEY_ARN } };
      if (command instanceof GetPublicKeyCommand) throw accessDenied;
      return {};
    }) as never);
    const provider = awsKmsCaKeySourceFactory(buildDeps());

    await expect(
      provider.createKey({
        projectId: "project",
        caName: "root-ca",
        keyAlgorithm: CertKeyAlgorithm.RSA_2048,
        input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
      })
    ).rejects.toThrow(BadRequestError);

    const deletion = send.mock.calls.map(([command]) => command as unknown).at(-1);
    expect(deletion).toBeInstanceOf(ScheduleKeyDeletionCommand);
    expect((deletion as ScheduleKeyDeletionCommand).input).toEqual({ KeyId: KEY_ARN, PendingWindowInDays: 30 });
  });

  test("only a key that signs with one algorithm requires it for CSR requests", async () => {
    const findOne = vi.fn();
    const service = caKeySourceServiceFactory({
      ...buildDeps(),
      certificateAuthoritySecretDAL: { findOne } as never
    });
    const required = (keySource: CertKeySource, keyAlgorithm: CertKeyAlgorithm) => {
      findOne.mockResolvedValueOnce({ keySource });
      return service.getRequiredSignatureAlgorithm({ caId: "ca", keyAlgorithm });
    };

    expect(await required(CertKeySource.AwsKms, CertKeyAlgorithm.ECDSA_P256)).toBe("ECDSA-SHA256");
    expect(await required(CertKeySource.AwsKms, CertKeyAlgorithm.ECDSA_P384)).toBe("ECDSA-SHA384");
    expect(await required(CertKeySource.AwsKms, CertKeyAlgorithm.ECDSA_P521)).toBe("ECDSA-SHA512");
    expect(await required(CertKeySource.AwsKms, CertKeyAlgorithm.RSA_2048)).toBeUndefined();
    expect(await required(CertKeySource.Hsm, CertKeyAlgorithm.ECDSA_P384)).toBeUndefined();
    expect(await required(CertKeySource.Infisical, CertKeyAlgorithm.ECDSA_P384)).toBeUndefined();
  });

  test("the registry rejects algorithms a key source cannot hold, including non-ECDSA composites on HSM", async () => {
    const service = caKeySourceServiceFactory(buildDeps());
    const createHsmKey = (keyAlgorithm: CertKeyAlgorithm) =>
      service.createKey({
        keySource: CertKeySource.Hsm,
        projectId: "project",
        caName: "root-ca",
        keyAlgorithm,
        input: { hsmConnectorId: "connector" }
      });

    await expect(createHsmKey(CertKeyAlgorithm.ECDSA_P521)).rejects.toThrow(/not supported for HSM-backed/);
    await expect(createHsmKey(CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512)).rejects.toThrow(BadRequestError);
    await expect(createHsmKey(CertKeyAlgorithm.MLDSA44_ED25519_SHA512)).rejects.toThrow(BadRequestError);
    await expect(
      service.createKey({
        keySource: CertKeySource.AwsKms,
        projectId: "project",
        caName: "root-ca",
        keyAlgorithm: CertKeyAlgorithm.SLH_DSA_SHA2_128F,
        input: { appConnectionId: "conn", region: AWSRegion.US_EAST_1 }
      })
    ).rejects.toThrow(/not supported for AWS KMS-backed/);
  });

  test("a composite CA keeps an ML-DSA key and a classical key in KMS and signs with both", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    await initializePqcSupport();
    try {
      const { createdKeySpecs, signCalls } = await compositeKms();

      const { reference, signer, certificate } = await createAndSignRoot(CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512);

      expect(createdKeySpecs).toEqual(["ML_DSA_65", "ECC_NIST_P256"]);
      expect(reference).toMatchObject({
        externalKeyId: COMPOSITE_CLASSICAL_ARN,
        postQuantumExternalKeyId: COMPOSITE_ML_DSA_ARN
      });
      expect(
        signCalls.map(({ KeyId, MessageType, SigningAlgorithm }) => ({ KeyId, MessageType, SigningAlgorithm }))
      ).toEqual(
        expect.arrayContaining([
          { KeyId: COMPOSITE_ML_DSA_ARN, MessageType: "EXTERNAL_MU", SigningAlgorithm: "ML_DSA_SHAKE_256" },
          { KeyId: COMPOSITE_CLASSICAL_ARN, MessageType: "RAW", SigningAlgorithm: "ECDSA_SHA_256" }
        ])
      );
      const parsed = AsnConvert.parse(certificate.rawData, Certificate);
      expect(parsed.signatureAlgorithm.algorithm).toBe("1.3.6.1.5.5.7.6.45");
      expect(parsed.tbsCertificate.subjectPublicKeyInfo.algorithm.algorithm).toBe("1.3.6.1.5.5.7.6.45");
      expect(await certificate.verify({ publicKey: signer.caPublicKey, signatureOnly: true })).toBe(true);
    } finally {
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    }
  });

  test("releases the ML-DSA key when the classical key of a composite CA cannot be created", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    const { deletedKeyIds } = await compositeKms({ failClassicalCreation: true });

    await expect(createAndSignRoot(CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512)).rejects.toThrow(BadRequestError);

    expect(deletedKeyIds).toEqual([COMPOSITE_ML_DSA_ARN]);
  });

  test("releases both keys when the composite public key cannot be assembled from them", async ({ skip }) => {
    if (!isOpensslAvailable) skip();
    const { deletedKeyIds } = await compositeKms({ malformedClassicalPublicKey: true });

    await expect(createAndSignRoot(CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512)).rejects.toThrow();

    expect(deletedKeyIds.sort()).toEqual([COMPOSITE_ML_DSA_ARN, COMPOSITE_CLASSICAL_ARN].sort());
  });
});
