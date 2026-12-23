import { AxiosError, AxiosHeaders } from "axios";

import { ZeroSslApiError } from "@app/domains/platform/app-connections/ce/module";
import {
  CaOrderOutcomeUnknownError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";

import { createZeroSslApiClient } from "./zerossl-api-client";
import { ZeroSslRevocationReason, ZeroSslValidationMethod } from "./zerossl-certificate-authority-enums";

const { httpGet, httpPost, createRequestClient } = vi.hoisted(() => {
  const get = vi.fn();
  const post = vi.fn();
  return { httpGet: get, httpPost: post, createRequestClient: vi.fn(() => ({ get, post })) };
});

vi.mock("@app/lib/config/request", () => ({ createRequestClient }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const axiosFailure = (status: number, data?: unknown) =>
  new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "error",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data
  });

describe("ZeroSSL API client", () => {
  const client = createZeroSslApiClient("Bearer zerossl-key", "https://zerossl.example/api");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("sends the auth header and base URL", () => {
    createZeroSslApiClient("Bearer zerossl-key", "https://zerossl.example/api");
    const [options] = vi.mocked(createRequestClient).mock.calls[0] as unknown as [
      { baseURL: string; headers: Record<string, string> }
    ];
    expect(options.baseURL).toBe("https://zerossl.example/api");
    expect(options.headers.Authorization).toBe("Bearer zerossl-key");
  });

  test("orders a certificate with a POST to /certificates", async () => {
    const body = { certificate_domains: "example.com", certificate_csr: "CSR", certificate_validity_days: 90 };
    httpPost.mockResolvedValueOnce({ status: 200, data: { id: "cert-1", status: "draft" } });

    await expect(client.createCertificate(body as never)).resolves.toEqual({ id: "cert-1", status: "draft" });
    expect(httpPost).toHaveBeenCalledWith("/certificates", body);
  });

  test("rejects an order response without a certificate id", async () => {
    httpPost.mockResolvedValueOnce({ status: 200, data: { status: "draft" } });
    await expect(client.createCertificate({} as never)).rejects.toThrow("missing certificate ID");
  });

  test("tells the user to check ZeroSSL when an order gets no answer or a server error", async () => {
    const noResponse = new AxiosError("socket hang up", "ECONNRESET");
    httpPost.mockRejectedValueOnce(noResponse).mockRejectedValueOnce(axiosFailure(502));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const error = await client.createCertificate({} as never).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CaOrderOutcomeUnknownError);
      expect((error as Error).message).toMatch(/check the certificate in your ZeroSSL account/);
    }
  });

  test("retries an order that never reached ZeroSSL or was rate limited", async () => {
    httpPost
      .mockRejectedValueOnce(new AxiosError("connect ECONNREFUSED", "ECONNREFUSED"))
      .mockRejectedValueOnce(axiosFailure(429));

    await expect(client.createCertificate({} as never)).rejects.toBeInstanceOf(RetryableCaError);
    await expect(client.createCertificate({} as never)).rejects.toBeInstanceOf(RetryableCaError);
  });

  test("keeps a refused order as a ZeroSSL error", async () => {
    httpPost.mockRejectedValueOnce(axiosFailure(400, { success: false, error: { code: 2817, type: "invalid" } }));
    await expect(client.createCertificate({} as never)).rejects.toBeInstanceOf(ZeroSslApiError);
  });

  test("fetches a certificate with a GET and URL-encodes the id", async () => {
    httpGet.mockResolvedValueOnce({ status: 200, data: { id: "a/b c", status: "pending_validation" } });

    await expect(client.getCertificate("a/b c")).resolves.toEqual({ id: "a/b c", status: "pending_validation" });
    expect(httpGet).toHaveBeenCalledWith("/certificates/a%2Fb%20c");
  });

  test("triggers CNAME validation with a POST to the challenges path", async () => {
    httpPost.mockResolvedValueOnce({ status: 200, data: { id: "cert-1", status: "pending_validation" } });

    await client.verifyDomains("cert/1");
    expect(httpPost).toHaveBeenCalledWith("/certificates/cert%2F1/challenges", {
      validation_method: ZeroSslValidationMethod.CnameCsrHash
    });
  });

  test("cancels a certificate with a POST and no body", async () => {
    httpPost.mockResolvedValueOnce({ status: 200, data: { success: 1 } });

    await expect(client.cancelCertificate("cert/1")).resolves.toBeUndefined();
    expect(httpPost).toHaveBeenCalledWith("/certificates/cert%2F1/cancel");
  });

  test("fails a cancellation that ZeroSSL does not confirm", async () => {
    httpPost.mockResolvedValueOnce({ status: 200, data: {} });
    await expect(client.cancelCertificate("cert-1")).rejects.toThrow("did not confirm success");
  });

  test("revokes a certificate with the reason in the body", async () => {
    httpPost.mockResolvedValueOnce({ status: 200, data: { success: true } });

    await client.revokeCertificate("cert/1", ZeroSslRevocationReason.KeyCompromise);
    expect(httpPost).toHaveBeenCalledWith("/certificates/cert%2F1/revoke", { reason: "keyCompromise" });
  });

  test("downloads the certificate and CA bundle from the JSON download path", async () => {
    httpGet.mockResolvedValueOnce({
      status: 200,
      data: { "certificate.crt": "  LEAF-PEM\n", "ca_bundle.crt": "BUNDLE-PEM\n" }
    });

    await expect(client.downloadCertificate("cert/1")).resolves.toEqual({
      certificatePem: "LEAF-PEM",
      caBundlePem: "BUNDLE-PEM"
    });
    expect(httpGet).toHaveBeenCalledWith("/certificates/cert%2F1/download/json");
  });

  test("fails a download with an empty CA bundle", async () => {
    httpGet.mockResolvedValueOnce({ status: 200, data: { "certificate.crt": "LEAF-PEM", "ca_bundle.crt": "" } });
    await expect(client.downloadCertificate("cert-1")).rejects.toThrow("empty CA bundle");
  });

  test("turns an HTTP 200 with success false into a ZeroSslApiError carrying the code", async () => {
    httpGet.mockResolvedValueOnce({
      status: 200,
      data: { success: false, error: { code: 2832, type: "certificate_not_found" } }
    });

    const error = await client.getCertificate("cert-1").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ZeroSslApiError);
    expect(error).toMatchObject({ code: 2832, status: 200 });
    expect((error as Error).message).toContain("certificate_not_found");
  });

  test("keeps the HTTP status of a non-2xx response without a ZeroSSL error body", async () => {
    httpGet.mockRejectedValueOnce(axiosFailure(503));

    const error = await client.getCertificate("cert-1").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ZeroSslApiError);
    expect(error).toMatchObject({ status: 503 });
    expect((error as Error).message).toContain("HTTP 503");
  });

  test("keeps the code of a ZeroSSL error body returned with a non-2xx status", async () => {
    httpPost.mockRejectedValueOnce(
      axiosFailure(400, { success: false, error: { code: 101, type: "invalid_api_key" } })
    );

    const error = await client.createCertificate({} as never).catch((err: unknown) => err);
    expect(error).toMatchObject({ status: 400, code: 101 });
  });
});
