import { AxiosError } from "axios";

import {
  assertZeroSslSuccessPayload,
  toZeroSslApiError,
  ZEROSSL_API_MAX_CONTENT_LENGTH,
  ZEROSSL_API_TIMEOUT_MS,
  ZeroSslApiError
} from "@app/domains/platform/app-connections/ce/module";
import { createRequestClient } from "@app/lib/config/request";
import {
  CaOrderOutcomeUnknownError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";

import { caTlsVerificationError, isCaRequestNeverSent } from "../certificate-authority-errors";
import { ZeroSslRevocationReason, ZeroSslValidationMethod } from "./zerossl-certificate-authority-enums";
import {
  TZeroSslActionResponse,
  TZeroSslCertificateResponse,
  TZeroSslCreateCertificateRequest,
  TZeroSslDownloadCertificateResponse
} from "./zerossl-certificate-authority-types";

export type TZeroSslApiClient = ReturnType<typeof createZeroSslApiClient>;

export const createZeroSslApiClient = (authHeader: string, baseURL: string, timeoutMs = ZEROSSL_API_TIMEOUT_MS) => {
  const client = createRequestClient(
    {
      baseURL,
      timeout: timeoutMs,
      maxContentLength: ZEROSSL_API_MAX_CONTENT_LENGTH,
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json"
      }
    },
    { retries: 0 }
  );

  const toOrderPlacementError = (error: unknown, action: string) => {
    if (!(error instanceof AxiosError)) return undefined;
    const { message } = toZeroSslApiError(error, action);
    if (isCaRequestNeverSent(error) || error.response?.status === 429) return new RetryableCaError(message);
    const tlsError = caTlsVerificationError("ZeroSSL", error);
    if (tlsError) return tlsError;
    if (!error.response || error.response.status >= 500) {
      return new CaOrderOutcomeUnknownError(
        `${message}. The order may have reached ZeroSSL: check the certificate in your ZeroSSL account before requesting it again.`
      );
    }
    return undefined;
  };

  const wrap = async <T>(
    fn: () => Promise<{ data: T; status: number }>,
    action: string,
    { placesOrder = false }: { placesOrder?: boolean } = {}
  ): Promise<T> => {
    try {
      const response = await fn();
      assertZeroSslSuccessPayload(response.data, action, response.status);
      return response.data;
    } catch (error: unknown) {
      throw (placesOrder && toOrderPlacementError(error, action)) || toZeroSslApiError(error, action);
    }
  };

  const createCertificate = async (body: TZeroSslCreateCertificateRequest): Promise<TZeroSslCertificateResponse> => {
    const data = await wrap(
      () => client.post<TZeroSslCertificateResponse>("/certificates", body),
      "certificate order placement",
      { placesOrder: true }
    );
    if (!data?.id) {
      throw new ZeroSslApiError({
        message: "ZeroSSL certificate order placement failed: response is missing certificate ID"
      });
    }
    return data;
  };

  const getCertificate = async (certificateId: string): Promise<TZeroSslCertificateResponse> => {
    const data = await wrap(
      () => client.get<TZeroSslCertificateResponse>(`/certificates/${encodeURIComponent(certificateId)}`),
      `certificate lookup for ${certificateId}`
    );
    if (!data || typeof data.status !== "string") {
      throw new ZeroSslApiError({
        message: `ZeroSSL certificate lookup for ${certificateId} failed: unexpected response shape`
      });
    }
    return data;
  };

  const downloadCertificate = async (
    certificateId: string
  ): Promise<{ certificatePem: string; caBundlePem: string }> => {
    const data = await wrap(
      () =>
        client.get<TZeroSslDownloadCertificateResponse>(
          `/certificates/${encodeURIComponent(certificateId)}/download/json`
        ),
      `certificate download for ${certificateId}`
    );
    const certificatePem = typeof data?.["certificate.crt"] === "string" ? data["certificate.crt"].trim() : "";
    const caBundlePem = typeof data?.["ca_bundle.crt"] === "string" ? data["ca_bundle.crt"].trim() : "";
    if (!certificatePem) {
      throw new ZeroSslApiError({
        message: `ZeroSSL certificate download for ${certificateId} returned an empty certificate`
      });
    }
    if (!caBundlePem) {
      throw new ZeroSslApiError({
        message: `ZeroSSL certificate download for ${certificateId} returned an empty CA bundle`
      });
    }
    return { certificatePem, caBundlePem };
  };

  const cancelCertificate = async (certificateId: string): Promise<void> => {
    const data = await wrap(
      () => client.post<TZeroSslActionResponse>(`/certificates/${encodeURIComponent(certificateId)}/cancel`),
      `certificate cancellation for ${certificateId}`
    );
    if (data?.success !== 1 && data?.success !== true) {
      throw new ZeroSslApiError({
        message: `ZeroSSL certificate cancellation for ${certificateId} did not confirm success`
      });
    }
  };

  const revokeCertificate = async (certificateId: string, reason: ZeroSslRevocationReason): Promise<void> => {
    const data = await wrap(
      () =>
        client.post<TZeroSslActionResponse>(`/certificates/${encodeURIComponent(certificateId)}/revoke`, { reason }),
      `certificate revocation for ${certificateId}`
    );
    if (data?.success !== 1 && data?.success !== true) {
      throw new ZeroSslApiError({
        message: `ZeroSSL certificate revocation for ${certificateId} did not confirm success`
      });
    }
  };

  const verifyDomains = async (certificateId: string): Promise<TZeroSslCertificateResponse> => {
    const data = await wrap(
      () =>
        client.post<TZeroSslCertificateResponse>(`/certificates/${encodeURIComponent(certificateId)}/challenges`, {
          validation_method: ZeroSslValidationMethod.CnameCsrHash
        }),
      `domain validation trigger for ${certificateId}`
    );
    if (!data || typeof data.status !== "string") {
      throw new ZeroSslApiError({
        message: `ZeroSSL domain validation trigger for ${certificateId} returned an unexpected response`
      });
    }
    return data;
  };

  return {
    createCertificate,
    getCertificate,
    downloadCertificate,
    cancelCertificate,
    revokeCertificate,
    verifyDomains
  };
};
