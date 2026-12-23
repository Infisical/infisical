import { AxiosError } from "axios";

import { BadRequestError } from "@app/lib/errors";
import {
  CaOrderOutcomeUnknownError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";

import { createGoDaddyApiClient } from "./godaddy-api-client";
import { TCreateCertificateRequest } from "./godaddy-certificate-authority-types";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { post }
}));

const BASE_URL = "https://godaddy.test";
const ORDER = {} as TCreateCertificateRequest;

const axiosErrorWithCode = (code: string) => new AxiosError("network failure", code);

const axiosErrorWithStatus = (status: number) =>
  new AxiosError("server failure", "ERR_BAD_RESPONSE", undefined, undefined, {
    status,
    statusText: "Service Unavailable",
    data: {},
    headers: {},
    config: {} as never
  });

describe("GoDaddy API client, certificate order placement", () => {
  const client = createGoDaddyApiClient("sso-key a:b", BASE_URL);

  beforeEach(() => vi.clearAllMocks());

  test("turns a refused connection into a retryable error", async () => {
    post.mockRejectedValue(axiosErrorWithCode("ECONNREFUSED"));

    await expect(client.createCertificate(ORDER)).rejects.toBeInstanceOf(RetryableCaError);
  });

  test("retries an order GoDaddy refused with 429, since no order was placed", async () => {
    post.mockRejectedValue(axiosErrorWithStatus(429));

    await expect(client.createCertificate(ORDER)).rejects.toBeInstanceOf(RetryableCaError);
  });

  test("asks the user to check GoDaddy after a 503 instead of retrying", async () => {
    post.mockRejectedValue(axiosErrorWithStatus(503));

    const error = await client.createCertificate(ORDER).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error).not.toBeInstanceOf(RetryableCaError);
    expect((error as Error).message).toContain("check the certificate in your GoDaddy account");
  });

  test("fails with a TLS trust error, not outcome unknown, when GoDaddy's certificate can't be verified", async () => {
    post.mockRejectedValue(axiosErrorWithCode("CERT_HAS_EXPIRED"));

    const error = await client.createCertificate(ORDER).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error).not.toBeInstanceOf(CaOrderOutcomeUnknownError);
    expect((error as Error).message).toContain("couldn't verify the HTTPS certificate of GoDaddy (CERT_HAS_EXPIRED)");
  });

  test("disables automatic HTTP retries on the order POST", async () => {
    post.mockResolvedValue({ data: {} });

    await client.createCertificate(ORDER);

    expect(post).toHaveBeenCalledWith(
      `${BASE_URL}/v1/certificates`,
      ORDER,
      expect.objectContaining({ "axios-retry": { retries: 0 } })
    );
  });
});
