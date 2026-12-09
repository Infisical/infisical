import { AxiosError } from "axios";

import { request } from "@app/lib/config/request";
import { BadRequestError } from "@app/lib/errors";
import { extractGoDaddyErrorMessage } from "@app/services/app-connection/godaddy/godaddy-connection-errors";
import {
  CaOrderOutcomeUnknownError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";

import { caTlsVerificationError, isCaRequestNeverSent } from "../certificate-authority-errors";
import {
  TCertificateBundleResponse,
  TCreateCertificateRequest,
  TCreateCertificateResponse,
  TGetCertificateResponse,
  TRenewCertificateRequest
} from "./godaddy-certificate-authority-types";

export type TGoDaddyApiClient = ReturnType<typeof createGoDaddyApiClient>;

export const createGoDaddyApiClient = (authHeader: string, baseURL: string) => {
  const headers = {
    Authorization: authHeader,
    "Content-Type": "application/json"
  };

  const wrap = <T>(fn: () => Promise<T>, action: string, { placesOrder = false }: { placesOrder?: boolean } = {}) =>
    fn().catch((error: unknown) => {
      if (error instanceof AxiosError) {
        const message = `GoDaddy ${action} failed: ${extractGoDaddyErrorMessage(error)}`;
        if (placesOrder && (isCaRequestNeverSent(error) || error.response?.status === 429)) {
          throw new RetryableCaError(message);
        }
        const tlsError = placesOrder ? caTlsVerificationError("GoDaddy", error) : undefined;
        if (tlsError) throw tlsError;
        if (placesOrder && (!error.response || error.response.status >= 500)) {
          throw new CaOrderOutcomeUnknownError(
            `${message}. The request may have reached GoDaddy: check the certificate in your GoDaddy account before requesting it again.`
          );
        }
        throw new BadRequestError({ message, error: { httpStatus: error.response?.status } });
      }
      throw error;
    });

  const createCertificate = async (body: TCreateCertificateRequest) =>
    wrap(
      async () => {
        const { data } = await request.post<TCreateCertificateResponse>(`${baseURL}/v1/certificates`, body, {
          headers,
          "axios-retry": { retries: 0 }
        });
        return data;
      },
      "certificate order placement",
      { placesOrder: true }
    );

  const getCertificate = async (certificateId: string) =>
    wrap(async () => {
      const { data } = await request.get<TGetCertificateResponse>(`${baseURL}/v1/certificates/${certificateId}`, {
        headers
      });
      return data;
    }, `certificate lookup for ${certificateId}`);

  const downloadCertificate = async (certificateId: string) =>
    wrap(async () => {
      const { data } = await request.get<TCertificateBundleResponse>(
        `${baseURL}/v1/certificates/${certificateId}/download`,
        { headers }
      );
      return data;
    }, `certificate download for ${certificateId}`);

  // GoDaddy renewal operates on the existing certificate id (POST .../renew → 202, no body),
  // so the renewed certificate keeps the same GoDaddy id. Only available 60 days before to 30 days
  // after the previous certificate's expiry — outside that window GoDaddy rejects the request.
  const renewCertificate = async (certificateId: string, body: TRenewCertificateRequest) =>
    wrap(
      async () => {
        await request.post(`${baseURL}/v1/certificates/${certificateId}/renew`, body, {
          headers,
          "axios-retry": { retries: 0 }
        });
      },
      `certificate renewal for ${certificateId}`,
      { placesOrder: true }
    );

  const revokeCertificate = async (certificateId: string, reason: string) =>
    wrap(async () => {
      await request.post(`${baseURL}/v1/certificates/${certificateId}/revoke`, { reason }, { headers });
    }, `certificate revocation for ${certificateId}`);

  return {
    createCertificate,
    getCertificate,
    downloadCertificate,
    renewCertificate,
    revokeCertificate
  };
};
