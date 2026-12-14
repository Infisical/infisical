import { KeyObject } from "node:crypto";

import { ACMPCAClient, RequestAlreadyProcessedException, RequestInProgressException } from "@aws-sdk/client-acm-pca";
import * as x509 from "@peculiar/x509";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAwsConnectionConfig } from "@app/domains/platform/app-connections/ce/module";
import { BadRequestError, InternalServerError } from "@app/lib/errors";
import {
  CaOrderOutcomeUnknownError,
  ExternalCaPendingError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";
import { CertKeyAlgorithm, CrlReason } from "@app/services/certificate/certificate-types";

import { CaStatus, CaType } from "../certificate-authority-enums";
import { AwsPcaCertificateAuthorityFns } from "./aws-pca-certificate-authority-fns";

const send = vi.fn();

vi.mock("@aws-sdk/client-acm-pca", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-acm-pca")>();
  return {
    ...actual,
    ACMPCAClient: vi.fn().mockImplementation(() => ({ send }))
  };
});

vi.mock("@app/lib/crypto/cryptography", async () => ({
  crypto: { isFipsModeEnabled: () => false, nativeCrypto: await import("node:crypto") }
}));
vi.mock("@app/lib/delay", () => ({ delay: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  decryptAppConnection: vi.fn().mockResolvedValue({}),
  getAwsConnectionConfig: vi.fn().mockResolvedValue({ credentials: {}, region: "us-east-1" })
}));

const CA_ID = "ca-1";

type TCreateArgs = Parameters<ReturnType<typeof AwsPcaCertificateAuthorityFns>["createCertificateAuthority"]>[0];

const buildFns = () =>
  AwsPcaCertificateAuthorityFns({
    kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
    kmsKeyService: {
      encryptWithKmsKey: vi.fn().mockResolvedValue(async () => ({ cipherTextBlob: Buffer.from("encrypted") }))
    },
    certificateDAL: {
      transaction: vi.fn((work: (tx: object) => Promise<void>) => work({})),
      create: vi.fn().mockResolvedValue({ id: "certificate-1" })
    },
    certificateBodyDAL: { create: vi.fn() },
    certificateSecretDAL: { create: vi.fn() },
    connectionAccessService: { findById: vi.fn().mockResolvedValue({ id: "connection-1" }) },
    certificateAuthorityDAL: {
      findByIdWithAssociatedCa: vi.fn().mockResolvedValue({
        id: CA_ID,
        name: "private-aws",
        projectId: "project-1",
        status: CaStatus.ACTIVE,
        enableDirectIssuance: true,
        externalCa: {
          id: "external-1",
          type: CaType.AWS_PCA,
          appConnectionId: "connection-1",
          configuration: {
            certificateAuthorityArn: "arn:aws:acm-pca:us-east-1:111122223333:certificate-authority/example",
            region: "us-east-1"
          }
        }
      })
    }
  } as unknown as Parameters<typeof AwsPcaCertificateAuthorityFns>[0]);

describe("AWS PCA revokeCertificate", () => {
  beforeEach(() => {
    send.mockReset();
  });

  it("treats a certificate AWS already revoked as revoked, so a retry can finish", async () => {
    send.mockRejectedValue(new RequestAlreadyProcessedException({ message: "already revoked", $metadata: {} }));

    await expect(
      buildFns().revokeCertificate({ caId: CA_ID, serialNumber: "0a1b", reason: CrlReason.KEY_COMPROMISE })
    ).resolves.toEqual({ alreadyRevoked: true });
  });

  it("still surfaces any other AWS error", async () => {
    const throttled = new Error("Rate exceeded");
    send.mockRejectedValue(throttled);

    await expect(
      buildFns().revokeCertificate({ caId: CA_ID, serialNumber: "0a1b", reason: CrlReason.KEY_COMPROMISE })
    ).rejects.toBe(throttled);
  });
});

describe("AWS PCA createCertificateAuthority setup check", () => {
  beforeEach(() => {
    send.mockReset();
  });

  const runSetup = () => {
    const fns = AwsPcaCertificateAuthorityFns({
      connectionAccessService: {
        findById: vi.fn().mockResolvedValue({ id: "connection-1", app: "aws" }),
        connectForProject: vi.fn().mockResolvedValue({})
      },
      certificateAuthorityDAL: {}
    } as unknown as Parameters<typeof AwsPcaCertificateAuthorityFns>[0]);

    return fns.createCertificateAuthority({
      name: "private-aws",
      projectId: "project-1",
      status: CaStatus.ACTIVE,
      configuration: {
        appConnectionId: "connection-1",
        certificateAuthorityArn: "arn:aws:acm-pca:us-east-1:111122223333:certificate-authority/example",
        region: "us-east-1"
      } as TCreateArgs["configuration"],
      actor: {} as TCreateArgs["actor"]
    });
  };

  const awsError = (name: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(name), { name, $metadata: {}, ...extra });

  it("answers a 400 naming the missing instance credentials when the role can't be assumed", async () => {
    const missingCredentials = new Error("Could not load credentials from any providers");
    missingCredentials.name = "CredentialsProviderError";
    send.mockRejectedValue(missingCredentials);

    const setup = runSetup();
    await expect(setup).rejects.toBeInstanceOf(BadRequestError);
    await expect(setup).rejects.toThrow("could not load its own AWS credentials to assume the AWS connection's role");
  });

  it.each([
    ["throttling", awsError("ThrottlingException", { $fault: "client", $metadata: { httpStatusCode: 400 } })],
    ["an AWS server fault", awsError("InternalFailure", { $fault: "server", $metadata: { httpStatusCode: 500 } })],
    ["a 503 from AWS", awsError("ServiceUnavailable", { $metadata: { httpStatusCode: 503 } })],
    ["a 429 from AWS", awsError("TooManyRequests", { $metadata: { httpStatusCode: 429 } })],
    ["a timeout after the SDK's retries", awsError("TimeoutError", { $metadata: { attempts: 3 } })]
  ])("answers %s with a retryable 500 rather than a 400", async (_label, error) => {
    send.mockRejectedValue(error);

    const setup = runSetup();
    await expect(setup).rejects.toBeInstanceOf(InternalServerError);
    await expect(setup).rejects.toThrow(
      `AWS Private CA did not answer Infisical's check (${error.name}). This is a temporary problem on AWS's side`
    );
  });

  it("names the network code when the connection to AWS fails", async () => {
    send.mockRejectedValue(awsError("Error", { code: "ECONNRESET", $metadata: { attempts: 3 } }));

    const setup = runSetup();
    await expect(setup).rejects.toBeInstanceOf(InternalServerError);
    await expect(setup).rejects.toThrow("Infisical could not reach AWS Private CA (ECONNRESET).");
  });

  it("names AWS STS when the connection's role can't be reached", async () => {
    vi.mocked(getAwsConnectionConfig).mockRejectedValueOnce(
      awsError("TimeoutError", { code: "ECONNREFUSED", $metadata: { attempts: 3 } })
    );

    await expect(runSetup()).rejects.toThrow("Infisical could not reach AWS STS (ECONNREFUSED).");
  });

  it("keeps a host that does not exist as a 400, since retrying can't fix it", async () => {
    send.mockRejectedValue(awsError("Error", { code: "ENOTFOUND", $metadata: { attempts: 3 } }));

    await expect(runSetup()).rejects.toBeInstanceOf(BadRequestError);
  });

  it("still answers a credential denial with a 400", async () => {
    send.mockRejectedValue(awsError("AccessDeniedException", { $fault: "client", $metadata: { httpStatusCode: 403 } }));

    await expect(runSetup()).rejects.toBeInstanceOf(BadRequestError);
  });
});

describe("AWS PCA orderCertificate while AWS is still issuing", () => {
  const CERTIFICATE_ARN = "arn:aws:acm-pca:us-east-1:111122223333:certificate-authority/example/certificate/abc";
  const ECDSA = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

  beforeEach(() => {
    send.mockReset();
  });

  const commandsSent = () => send.mock.calls.map(([command]) => (command as object).constructor.name);

  const answerAws = (
    getCertificate: () => Promise<unknown>,
    {
      describeCa = async () => ({
        CertificateAuthority: { CertificateAuthorityConfiguration: { KeyAlgorithm: "EC_prime256v1" } }
      }),
      issue = async () => ({ CertificateArn: CERTIFICATE_ARN })
    }: { describeCa?: () => Promise<unknown>; issue?: () => Promise<unknown> } = {}
  ) =>
    send.mockImplementation(async (command: object) => {
      switch (command.constructor.name) {
        case "DescribeCertificateAuthorityCommand":
          return describeCa();
        case "IssueCertificateCommand":
          return issue();
        default:
          return getCertificate();
      }
    });

  const awsFault = (name: string, httpStatusCode: number) =>
    Promise.reject(Object.assign(new Error("Service unavailable"), { name, $metadata: { httpStatusCode } }));

  const inProgress = () => Promise.reject(new RequestInProgressException({ message: "in progress", $metadata: {} }));

  const generateKeyPem = async () => {
    const keys = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
    return { keys, pem: KeyObject.from(keys.privateKey).export({ format: "pem", type: "pkcs8" }) as string };
  };

  const certificateFor = async (keys: CryptoKeyPair) =>
    (
      await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "01",
        name: "CN=web.example.com",
        notBefore: new Date(Date.now() - 60_000),
        notAfter: new Date(Date.now() + 86_400_000),
        keys,
        signingAlgorithm: ECDSA
      })
    ).toString("pem");

  const order = (extra: Partial<Parameters<ReturnType<typeof AwsPcaCertificateAuthorityFns>["orderCertificate"]>[0]>) =>
    buildFns().orderCertificate({
      caId: CA_ID,
      idempotencyKey: "request-1",
      commonName: "web.example.com",
      validity: { ttl: "1d" },
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
      isRenewal: false,
      ...extra
    } as Parameters<ReturnType<typeof AwsPcaCertificateAuthorityFns>["orderCertificate"]>[0]);

  it("saves the key before IssueCertificate and the ARN after it, then reports pending instead of sleeping", async () => {
    answerAws(inProgress);
    const saves: { submission: object; commandsBefore: string[] }[] = [];
    const onSubmitted = vi.fn(async (submission: object) => {
      saves.push({ submission, commandsBefore: commandsSent() });
    });

    const result = order({ onSubmitted });

    await expect(result).rejects.toBeInstanceOf(ExternalCaPendingError);
    await expect(result).rejects.toThrow(
      `Waiting for AWS Private CA to issue the certificate (ARN: ${CERTIFICATE_ARN})`
    );
    expect(Object.keys(saves[0].submission)).toEqual(["privateKey"]);
    expect(saves[0].commandsBefore).not.toContain("IssueCertificateCommand");
    expect(saves[1].submission).toEqual({ certificateArn: CERTIFICATE_ARN });
  });

  it("resumes from the saved ARN without issuing again and stores the certificate with the saved key", async () => {
    const { keys, pem } = await generateKeyPem();
    const certificate = await certificateFor(keys);
    answerAws(async () => ({ Certificate: certificate, CertificateChain: "" }));

    const result = await order({ resume: { certificateArn: CERTIFICATE_ARN, privateKey: pem } });

    expect(result.privateKey).toBe(pem);
    expect(commandsSent()).toEqual(["GetCertificateCommand"]);
    expect(
      (send.mock.calls[0][0] as { input: { CertificateAuthorityArn: string } }).input.CertificateAuthorityArn
    ).toBe("arn:aws:acm-pca:us-east-1:111122223333:certificate-authority/example");
  });

  it("fails with a readable message when the certificate AWS returns carries another key", async () => {
    const [saved, other] = await Promise.all([generateKeyPem(), generateKeyPem()]);
    const certificate = await certificateFor(other.keys);
    answerAws(async () => ({ Certificate: certificate, CertificateChain: "" }));

    await expect(order({ resume: { certificateArn: CERTIFICATE_ARN, privateKey: saved.pem } })).rejects.toThrow(
      `AWS Private CA 'private-aws' returned a certificate for ${CERTIFICATE_ARN} whose public key doesn't match this request's key.`
    );
  });

  it("retries when AWS Private CA can't describe the CA, before anything is issued", async () => {
    answerAws(inProgress, { describeCa: () => awsFault("ServiceUnavailableException", 503) });

    await expect(order({})).rejects.toBeInstanceOf(RetryableCaError);
    expect(commandsSent()).not.toContain("IssueCertificateCommand");
  });

  it("stops with outcome unknown, naming the AWS error code, when IssueCertificate fails on AWS's side", async () => {
    answerAws(inProgress, { issue: () => awsFault("InternalFailure", 500) });

    const result = order({});

    await expect(result).rejects.toBeInstanceOf(CaOrderOutcomeUnknownError);
    await expect(result).rejects.toThrow(
      "AWS Private CA didn't confirm the certificate request (InternalFailure). A certificate for 'web.example.com' may have been issued"
    );
  });

  it("retries later when AWS Private CA throttles every IssueCertificate attempt, since nothing was issued", async () => {
    answerAws(inProgress, { issue: () => awsFault("ThrottlingException", 400) });

    await expect(order({})).rejects.toBeInstanceOf(RetryableCaError);
    expect(commandsSent().filter((name) => name === "IssueCertificateCommand")).toHaveLength(3);
  });

  const issueTokens = () =>
    send.mock.calls
      .map(([command]) => command as { constructor: { name: string }; input: { IdempotencyToken?: string } })
      .filter((command) => command.constructor.name === "IssueCertificateCommand")
      .map((command) => command.input.IdempotencyToken);

  it("sends IssueCertificate again with the same token after a 500, and carries on with the ARN AWS returns", async () => {
    const issue = vi
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => awsFault("InternalFailure", 500))
      .mockResolvedValueOnce({ CertificateArn: CERTIFICATE_ARN });
    answerAws(inProgress, { issue });

    const result = order({});

    await expect(result).rejects.toBeInstanceOf(ExternalCaPendingError);
    await expect(result).rejects.toThrow(CERTIFICATE_ARN);
    expect(issueTokens()).toHaveLength(2);
    expect(new Set(issueTokens()).size).toBe(1);
  });

  it("stops with outcome unknown when a throttled retry follows a 500", async () => {
    const issue = vi
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => awsFault("ThrottlingException", 400))
      .mockImplementationOnce(() => awsFault("InternalFailure", 500))
      .mockImplementationOnce(() => awsFault("ThrottlingException", 400));
    answerAws(inProgress, { issue });

    await expect(order({})).rejects.toBeInstanceOf(CaOrderOutcomeUnknownError);
  });

  it("stops with outcome unknown when a later IssueCertificate attempt fails for another reason after a 500", async () => {
    const issue = vi
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => awsFault("InternalFailure", 500))
      .mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error("denied"), { name: "AccessDeniedException", $metadata: { httpStatusCode: 403 } })
        )
      );
    answerAws(inProgress, { issue });

    await expect(order({})).rejects.toBeInstanceOf(CaOrderOutcomeUnknownError);
  });

  it("keeps waiting on the issued ARN when GetCertificate fails on AWS's side", async () => {
    answerAws(() => awsFault("ServiceUnavailableException", 503));

    const result = order({ resume: { certificateArn: CERTIFICATE_ARN, privateKey: (await generateKeyPem()).pem } });

    await expect(result).rejects.toBeInstanceOf(ExternalCaPendingError);
    await expect(result).rejects.toThrow(CERTIFICATE_ARN);
  });

  it("keeps waiting on the issued ARN when AWS STS can't assume the connection's role", async () => {
    vi.mocked(getAwsConnectionConfig).mockImplementationOnce(() => awsFault("ServiceUnavailable", 503));

    const result = order({ resume: { certificateArn: CERTIFICATE_ARN, privateKey: (await generateKeyPem()).pem } });

    await expect(result).rejects.toBeInstanceOf(ExternalCaPendingError);
    await expect(result).rejects.toThrow(CERTIFICATE_ARN);
  });

  it("retries when AWS STS can't assume the connection's role, before anything is issued", async () => {
    vi.mocked(getAwsConnectionConfig).mockImplementationOnce(() => awsFault("ServiceUnavailable", 503));

    const result = order({});

    await expect(result).rejects.toBeInstanceOf(RetryableCaError);
    await expect(result).rejects.toThrow("AWS STS is temporarily unavailable (ServiceUnavailable).");
    expect(commandsSent()).toEqual([]);
  });

  it("refuses a saved ARN from a different AWS Private CA than the one now configured", async () => {
    const otherCaCertificateArn = "arn:aws:acm-pca:us-east-1:111122223333:certificate-authority/other/certificate/abc";

    const result = order({
      resume: { certificateArn: otherCaCertificateArn, privateKey: (await generateKeyPem()).pem }
    });

    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow("now points to a different AWS Private CA");
    await expect(result).rejects.not.toThrow("certificate-authority/example/");
    expect(commandsSent()).toEqual([]);
  });

  it("sends each AWS Private CA call once, so a throttle means AWS refused that call", async () => {
    vi.mocked(ACMPCAClient).mockClear();

    await order({}).catch(() => undefined);

    expect(vi.mocked(ACMPCAClient).mock.calls[0]?.[0]).toMatchObject({ maxAttempts: 1 });
  });

  it("doesn't build a new CSR when it resumes polling a saved ARN", async () => {
    const { keys, pem } = await generateKeyPem();
    const certificate = await certificateFor(keys);
    answerAws(async () => ({ Certificate: certificate, CertificateChain: "" }));
    const buildCsr = vi.spyOn(x509.Pkcs10CertificateRequestGenerator, "create");

    await order({ resume: { certificateArn: CERTIFICATE_ARN, privateKey: pem } });

    expect(buildCsr).not.toHaveBeenCalled();
    buildCsr.mockRestore();
  });
});
