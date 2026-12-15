import { AxiosError, AxiosHeaders } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BadRequestError } from "@app/lib/errors";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { authenticateVenafiTpp } from "@app/services/app-connection/venafi-tpp/venafi-tpp-connection-fns";
import { ExternalCaPendingError, RetryableCaError } from "@app/services/certificate-common/certificate-request-errors";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { CaStatus, CaType } from "../certificate-authority-enums";
import { VenafiTppCertificateAuthorityFns } from "./venafi-tpp-certificate-authority-fns";

vi.mock("@app/lib/crypto/cryptography", async () => ({
  crypto: { isFipsModeEnabled: () => false, nativeCrypto: await import("node:crypto") }
}));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/services/app-connection/app-connection-fns", () => ({
  decryptAppConnectionCredentials: vi.fn().mockResolvedValue({
    tppUrl: "https://tpp.example.com",
    clientId: "client-1",
    username: "svc-pki",
    password: "example-password"
  })
}));
vi.mock("@app/services/app-connection/venafi-tpp/venafi-tpp-connection-fns", () => ({
  authenticateVenafiTpp: vi.fn(),
  getVenafiTppHeaders: vi.fn(),
  requestWithVenafiTppGateway: vi.fn(),
  revokeVenafiTppToken: vi.fn()
}));

const buildFns = () =>
  VenafiTppCertificateAuthorityFns({
    kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-1") },
    kmsKeyService: {
      encryptWithKmsKey: vi.fn().mockResolvedValue(async () => ({ cipherTextBlob: Buffer.from("encrypted") }))
    },
    appConnectionDAL: {
      findById: vi.fn().mockResolvedValue({
        id: "connection-1",
        app: AppConnection.VenafiTpp,
        orgId: "org-1",
        encryptedCredentials: Buffer.from("encrypted")
      })
    },
    gatewayRoutingService: { resolveEffectiveGatewayId: vi.fn().mockResolvedValue(undefined) },
    certificateAuthorityDAL: {
      findByIdWithAssociatedCa: vi.fn().mockResolvedValue({
        id: "ca-1",
        name: "corp-venafi",
        projectId: "project-1",
        status: CaStatus.ACTIVE,
        enableDirectIssuance: true,
        externalCa: {
          id: "external-1",
          type: CaType.VENAFI_TPP,
          appConnectionId: "connection-1",
          configuration: { policyDN: "\\VED\\Policy\\Certificates" }
        }
      })
    }
  } as unknown as Parameters<typeof VenafiTppCertificateAuthorityFns>[0]);

const CERTIFICATE_DN = "\\VED\\Policy\\Certificates\\app.example.com";

const order = (resume?: { certificateDN: string; privateKey: string }) =>
  buildFns().orderCertificate({
    caId: "ca-1",
    commonName: "app.example.com",
    validity: { ttl: "30d" },
    keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
    ...(resume && { resume })
  } as Parameters<ReturnType<typeof VenafiTppCertificateAuthorityFns>["orderCertificate"]>[0]);

describe("Venafi TPP sign-in failures", () => {
  beforeEach(() => {
    vi.mocked(authenticateVenafiTpp).mockReset();
  });

  it("fails with a TLS trust error instead of retrying when TPP's certificate can't be verified", async () => {
    vi.mocked(authenticateVenafiTpp).mockRejectedValue(new AxiosError("certificate has expired", "CERT_HAS_EXPIRED"));

    const error = await order().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error).not.toBeInstanceOf(RetryableCaError);
    expect((error as Error).message).toContain("Venafi TPP (CERT_HAS_EXPIRED)");
    expect((error as Error).message).toContain("Check the certificate your Venafi TPP server presents.");
    expect((error as Error).message).not.toContain("App Connection");
  });

  it("doesn't keep waiting on a submitted order when TPP's certificate can't be verified", async () => {
    vi.mocked(authenticateVenafiTpp).mockRejectedValue(new AxiosError("certificate has expired", "CERT_HAS_EXPIRED"));

    const error = await order({ certificateDN: CERTIFICATE_DN, privateKey: "unused" }).catch(
      (caught: unknown) => caught
    );

    expect(error).not.toBeInstanceOf(ExternalCaPendingError);
    expect((error as Error).message).toBe(
      `Venafi TPP accepted the certificate request (DN: ${CERTIFICATE_DN}), but Infisical couldn't verify its HTTPS certificate (CERT_HAS_EXPIRED) to retrieve it. Check the certificate your Venafi TPP server presents.`
    );
  });

  it("keeps waiting on a submitted order when TPP rate-limits the sign-in", async () => {
    vi.mocked(authenticateVenafiTpp).mockRejectedValue(
      new AxiosError("Too Many Requests", "ERR_BAD_REQUEST", undefined, undefined, {
        status: 429,
        statusText: "Too Many Requests",
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: ""
      })
    );

    const error = await order({ certificateDN: CERTIFICATE_DN, privateKey: "unused" }).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(ExternalCaPendingError);
  });

  it("still retries a sign-in that never reached TPP", async () => {
    vi.mocked(authenticateVenafiTpp).mockRejectedValue(new AxiosError("connect ECONNREFUSED", "ECONNREFUSED"));

    await expect(order()).rejects.toBeInstanceOf(RetryableCaError);
  });
});
