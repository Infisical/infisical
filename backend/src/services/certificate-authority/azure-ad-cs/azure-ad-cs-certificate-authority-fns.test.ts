import { AxiosError, AxiosHeaders } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BadRequestError } from "@app/lib/errors";
import {
  CaOrderOutcomeUnknownError,
  ExternalCaPendingError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { CaStatus, CaType } from "../certificate-authority-enums";
import { AzureAdCsCertificateAuthorityFns } from "./azure-ad-cs-certificate-authority-fns";

const post = vi.fn();

vi.mock("@app/lib/crypto/cryptography", async () => ({
  crypto: { isFipsModeEnabled: () => false, nativeCrypto: await import("node:crypto") }
}));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  getAzureADCSConnectionCredentials: vi.fn().mockResolvedValue({
    username: "CORP\\svc-pki",
    password: "example-password",
    adcsUrl: "https://ca01.corp.example.com",
    sslRejectUnauthorized: true
  }),
  createAdcsHttpClient: vi.fn(() => ({ post, get: vi.fn() }))
}));

const buildFns = () =>
  AzureAdCsCertificateAuthorityFns({
    kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
    kmsKeyService: {
      encryptWithKmsKey: vi.fn().mockResolvedValue(async () => ({ cipherTextBlob: Buffer.from("encrypted") }))
    },
    certificateAuthorityDAL: {
      findByIdWithAssociatedCa: vi.fn().mockResolvedValue({
        id: "ca-1",
        name: "corp-adcs",
        projectId: "project-1",
        status: CaStatus.ACTIVE,
        enableDirectIssuance: true,
        externalCa: { id: "external-1", type: CaType.AZURE_AD_CS, dnsAppConnectionId: "connection-1" }
      })
    }
  } as unknown as Parameters<typeof AzureAdCsCertificateAuthorityFns>[0]);

const orderCertificate = (template?: string) =>
  buildFns().orderCertificate({
    caId: "ca-1",
    commonName: "app.example.com",
    template,
    validity: { ttl: "30d" },
    keyAlgorithm: CertKeyAlgorithm.ECDSA_P256
  });

const axiosError = (code: string, status?: number) =>
  new AxiosError(
    `request failed (${code})`,
    code,
    undefined,
    undefined,
    status ? { status, statusText: "", headers: {}, config: { headers: new AxiosHeaders() }, data: "" } : undefined
  );

describe("Azure AD CS certificate submission", () => {
  beforeEach(() => {
    post.mockReset();
  });

  it("a request that was never sent is retryable", async () => {
    post.mockRejectedValue(axiosError("ECONNREFUSED"));
    await expect(orderCertificate()).rejects.toBeInstanceOf(RetryableCaError);
  });

  it("a submission that lost its response is outcome unknown", async () => {
    post.mockRejectedValue(axiosError("ECONNRESET"));
    const error = await orderCertificate().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CaOrderOutcomeUnknownError);
    expect((error as Error).message).toContain("check the CA's issued and pending requests");
  });

  it("a lost response from the NTLM client's own axios copy is outcome unknown", async () => {
    post.mockRejectedValue(Object.assign(new Error("socket hang up"), { isAxiosError: true, code: "ECONNRESET" }));
    await expect(orderCertificate()).rejects.toBeInstanceOf(CaOrderOutcomeUnknownError);
  });

  it("a server error on the submission is outcome unknown", async () => {
    post.mockRejectedValue(axiosError("ERR_BAD_RESPONSE", 503));
    await expect(orderCertificate()).rejects.toBeInstanceOf(CaOrderOutcomeUnknownError);
  });

  it("a lost response stays outcome unknown when the template name looks like an OID error", async () => {
    post.mockRejectedValue(axiosError("ERR_BAD_RESPONSE", 503));
    const error = await orderCertificate("OID resolution error").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CaOrderOutcomeUnknownError);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("a pending response that carries a certificate is polled by request ID, not accepted", async () => {
    post.mockResolvedValue({
      data: "Your certificate request was taken under submission. ReqID=42 -----BEGIN CERTIFICATE-----\nTUlJQg==\n-----END CERTIFICATE-----"
    });
    const onSubmitted = vi.fn();
    const error = await buildFns()
      .orderCertificate({
        caId: "ca-1",
        commonName: "app.example.com",
        validity: { ttl: "30d" },
        keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        onSubmitted
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExternalCaPendingError);
    expect(onSubmitted).toHaveBeenCalledWith({ requestId: "42" });
  });

  it("a server certificate that can't be verified is a TLS trust error, not outcome unknown", async () => {
    post.mockRejectedValue(axiosError("UNABLE_TO_VERIFY_LEAF_SIGNATURE"));
    const error = await orderCertificate().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error).not.toBeInstanceOf(CaOrderOutcomeUnknownError);
    expect((error as Error).message).toContain("the SSL Certificate on the App Connection's SSL tab");
  });

  it("a refused submission stays a plain error", async () => {
    post.mockRejectedValue(axiosError("ERR_BAD_REQUEST", 403));
    const error = await orderCertificate().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BadRequestError);
    expect(error).not.toBeInstanceOf(CaOrderOutcomeUnknownError);
    expect(error).not.toBeInstanceOf(RetryableCaError);
  });
});
