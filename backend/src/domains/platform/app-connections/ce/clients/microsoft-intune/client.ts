/* eslint-disable max-classes-per-file */
import { AxiosError } from "axios";
import { randomUUID } from "crypto";
import { z } from "zod";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { MicrosoftIntuneConnectionMethod } from "../../models/providers/microsoft-intune/microsoft-intune-connection-enums";
import {
  TIntuneRevocationResult,
  TIntuneScepValidationResponse,
  TMicrosoftEntraTokenResponse,
  TMicrosoftGraphServicePrincipalEndpointsResponse,
  TMicrosoftIntuneConnectionConfig,
  TMicrosoftIntuneConnectionCredentials
} from "../../models/providers/microsoft-intune/microsoft-intune-connection-types";
import { AzureTokenClient } from "../shared-azure/client";
import { assertIntuneNotificationAccepted, INTUNE_SUCCESS_CODE, toIntuneDiscoveryError } from "./errors";

// Intune's well-known first-party app id; its service principal exposes the SCEP validation endpoint.
const INTUNE_WELL_KNOWN_APP_ID = "0000000a-0000-0000-c000-000000000000";
const SCEP_VALIDATION_SERVICE_NAME = "ScepRequestValidationFEService";
const PKI_CONNECTOR_SERVICE_NAME = "PkiConnectorFEService";
const INTUNE_API_VERSION = "2018-02-20";
const INTUNE_PKI_CONNECTOR_API_VERSION = "5019-05-05";
export const INTUNE_MAX_REVOCATION_REQUESTS = 500;
const INTUNE_PKI_CONNECTOR_TIMEOUT_MS = 30_000;

export const MicrosoftEntraTokenResource = {
  Graph: "https://graph.microsoft.com/.default",
  Intune: "https://api.manage.microsoft.com/.default"
} as const;

// Sent to Intune on every call to attribute the request.
const INTUNE_CALLER_INFO = "Infisical";

export const microsoftIntuneConnectionOption = () => {
  return {
    name: "Microsoft Intune" as const,
    app: AppConnectionProvider.MicrosoftIntune as const,
    methods: Object.values(MicrosoftIntuneConnectionMethod) as [MicrosoftIntuneConnectionMethod.ClientSecret]
  };
};

const ENTRA_TOKEN_EXPIRY_SKEW_SECONDS = 300;

const INTUNE_SERVICE_HOST = "manage.microsoft.com";

const IntuneRevocationRequestsResponseSchema = z.object({ value: z.array(z.unknown()) });

const IntuneRevocationRequestSchema = z.object({
  requestContext: z.string().min(1),
  serialNumber: z.string().min(1),
  issuerName: z.string().nullish()
});

export class MicrosoftIntuneClient {
  constructor(
    private readonly connection: {
      credentials: Pick<TMicrosoftIntuneConnectionCredentials, "tenantId" | "clientId" | "clientSecret">;
      method?: TMicrosoftIntuneConnectionConfig["method"];
    }
  ) {}

  async getEntraToken(scope: string): Promise<{ accessToken: string; expiresAt: number }> {
    const { tenantId, clientId, clientSecret } = this.connection.credentials;

    try {
      const { data } = await new AzureTokenClient(tenantId).withClientSecret<TMicrosoftEntraTokenResponse>({
        scope,
        clientId,
        clientSecret
      });

      const lifetimeSeconds = Math.max(data.expires_in - ENTRA_TOKEN_EXPIRY_SKEW_SECONDS, 0);
      return { accessToken: data.access_token, expiresAt: Date.now() + lifetimeSeconds * 1000 };
    } catch (err) {
      if (err instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to obtain Microsoft Entra access token: ${
            (err.response?.data as { error_description?: string })?.error_description || err.message
          }`
        });
      }
      throw new ExternalSystemError({ message: "Failed to obtain Microsoft Entra access token" });
    }
  }

  private static assertIntuneServiceUri(uri: string, serviceLabel: string) {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new RuleViolationError({ message: `Microsoft Intune returned a malformed ${serviceLabel} service URL.` });
    }

    const isIntuneHost = parsed.hostname === INTUNE_SERVICE_HOST || parsed.hostname.endsWith(`.${INTUNE_SERVICE_HOST}`);
    if (parsed.protocol !== "https:" || !isIntuneHost) {
      throw new RuleViolationError({
        message: `Refusing the ${serviceLabel} service at '${parsed.host}' because it is not an HTTPS ${INTUNE_SERVICE_HOST} endpoint.`
      });
    }
  }

  private static async discoverIntuneServiceUri({
    graphAccessToken,
    serviceName,
    serviceLabel,
    notFoundMessage
  }: {
    graphAccessToken: string;
    serviceName: string;
    serviceLabel: string;
    notFoundMessage: string;
  }) {
    try {
      const { data } = await request.get<TMicrosoftGraphServicePrincipalEndpointsResponse>(
        `https://graph.microsoft.com/v1.0/servicePrincipals(appId='${INTUNE_WELL_KNOWN_APP_ID}')/endpoints`,
        {
          headers: {
            Authorization: `Bearer ${graphAccessToken}`,
            Accept: "application/json"
          }
        }
      );

      const endpoint = data.value?.find((e) => e.providerName === serviceName);
      if (!endpoint?.uri) {
        throw new RuleViolationError({ message: notFoundMessage });
      }

      const serviceUri = endpoint.uri.replace(/\/+$/, "");
      MicrosoftIntuneClient.assertIntuneServiceUri(serviceUri, serviceLabel);

      return serviceUri;
    } catch (err) {
      throw toIntuneDiscoveryError(err, serviceLabel);
    }
  }

  // eslint-disable-next-line class-methods-use-this
  async discoverScepValidationServiceUri(graphAccessToken: string) {
    return MicrosoftIntuneClient.discoverIntuneServiceUri({
      graphAccessToken,
      serviceName: SCEP_VALIDATION_SERVICE_NAME,
      serviceLabel: "SCEP validation",
      notFoundMessage:
        "Could not locate the Intune SCEP validation service. Ensure the Entra application has the Intune 'scep_challenge_provider' permission with admin consent granted."
    });
  }

  // eslint-disable-next-line class-methods-use-this
  async discoverPkiConnectorServiceUri(graphAccessToken: string) {
    return MicrosoftIntuneClient.discoverIntuneServiceUri({
      graphAccessToken,
      serviceName: PKI_CONNECTOR_SERVICE_NAME,
      serviceLabel: "certificate revocation",
      notFoundMessage: "Could not locate the Intune certificate revocation service for this tenant."
    });
  }

  async validateCredentials() {
    const { credentials, method } = this.connection;

    switch (method) {
      case MicrosoftIntuneConnectionMethod.ClientSecret: {
        const { accessToken: graphToken } = await this.getEntraToken(MicrosoftEntraTokenResource.Graph);
        await this.discoverScepValidationServiceUri(graphToken);
        await this.getEntraToken(MicrosoftEntraTokenResource.Intune);

        return {
          tenantId: credentials.tenantId,
          clientId: credentials.clientId,
          clientSecret: credentials.clientSecret
        };
      }
      default:
        throw new ExternalSystemError({
          message: `Unhandled Microsoft Intune connection method: ${String(method)}`
        });
    }
  }
}

export class IntuneServiceClient {
  constructor(
    private readonly serviceUri: string,
    private readonly intuneAccessToken: string
  ) {}

  private static intuneScepActionHeaders(intuneAccessToken: string, apiVersion = INTUNE_API_VERSION) {
    return {
      Authorization: `Bearer ${intuneAccessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "api-version": apiVersion,
      "client-request-id": randomUUID()
    };
  }

  private static intunePkiConnectorRequestConfig(intuneAccessToken: string) {
    return {
      timeout: INTUNE_PKI_CONNECTOR_TIMEOUT_MS,
      headers: {
        ...IntuneServiceClient.intuneScepActionHeaders(intuneAccessToken, INTUNE_PKI_CONNECTOR_API_VERSION),
        UserAgent: INTUNE_CALLER_INFO
      }
    };
  }

  async validateScepRequest({
    transactionId,
    certificateRequest
  }: {
    transactionId: string;
    certificateRequest: string;
  }): Promise<{ allowed: boolean; errorDescription?: string }> {
    try {
      const { data } = await safeRequest.post<TIntuneScepValidationResponse>(
        `${this.serviceUri}/ScepActions/validateRequest`,
        {
          request: {
            transactionId,
            certificateRequest,
            callerInfo: INTUNE_CALLER_INFO
          }
        },
        { headers: IntuneServiceClient.intuneScepActionHeaders(this.intuneAccessToken) }
      );

      if (data?.code && data.code.toLowerCase() === INTUNE_SUCCESS_CODE) {
        return { allowed: true };
      }

      return {
        allowed: false,
        errorDescription: data?.errorDescription || data?.code || "Intune rejected the request"
      };
    } catch (err) {
      if (err instanceof AxiosError) {
        const body = err.response?.data as TIntuneScepValidationResponse | undefined;
        return {
          allowed: false,
          errorDescription: body?.errorDescription || body?.code || err.message
        };
      }
      return { allowed: false, errorDescription: "Failed to reach the Intune SCEP validation service" };
    }
  }

  async sendSuccessNotification(notification: {
    transactionId: string;
    certificateRequest: string;
    certificateThumbprint: string;
    certificateSerialNumber: string;
    certificateExpirationDateUtc: string;
    issuingCertificateAuthority: string;
    caConfiguration: string;
  }) {
    const { data } = await safeRequest.post<TIntuneScepValidationResponse>(
      `${this.serviceUri}/ScepActions/successNotification`,
      { notification: { ...notification, callerInfo: INTUNE_CALLER_INFO } },
      { headers: IntuneServiceClient.intuneScepActionHeaders(this.intuneAccessToken) }
    );

    assertIntuneNotificationAccepted(data, "success notification");
  }

  async sendFailureNotification(notification: {
    transactionId: string;
    certificateRequest: string;
    hResult: number;
    errorDescription: string;
  }) {
    const { data } = await safeRequest.post<TIntuneScepValidationResponse>(
      `${this.serviceUri}/ScepActions/failureNotification`,
      { notification: { ...notification, callerInfo: INTUNE_CALLER_INFO } },
      { headers: IntuneServiceClient.intuneScepActionHeaders(this.intuneAccessToken) }
    );

    assertIntuneNotificationAccepted(data, "failure notification");
  }

  async downloadRevocationRequests(caConfiguration: string) {
    const { data } = await safeRequest.post<unknown>(
      `${this.serviceUri}/CertificateAuthorityRequests/downloadRevocationRequests`,
      { downloadParameters: { maxRequests: INTUNE_MAX_REVOCATION_REQUESTS, issuerName: caConfiguration } },
      { ...IntuneServiceClient.intunePkiConnectorRequestConfig(this.intuneAccessToken), "axios-retry": { retries: 0 } }
    );

    if (data === undefined || data === null || data === "") return [];

    const response = IntuneRevocationRequestsResponseSchema.safeParse(data);
    if (!response.success) {
      throw new RuleViolationError({ message: "Intune returned revocation requests in an unexpected format." });
    }

    return response.data.value.flatMap((entry) => {
      const revocationRequest = IntuneRevocationRequestSchema.safeParse(entry);
      if (revocationRequest.success) return [revocationRequest.data];
      const { requestContext, serialNumber } = (entry ?? {}) as { requestContext?: unknown; serialNumber?: unknown };
      logger.warn(
        `Skipping a malformed Intune revocation request [requestContext=${String(requestContext)}] [serial=${String(serialNumber)}]`
      );
      return [];
    });
  }

  async uploadRevocationResults(results: TIntuneRevocationResult[]) {
    const { data } = await safeRequest.post<{ value?: boolean }>(
      `${this.serviceUri}/CertificateAuthorityRequests/uploadRevocationResults`,
      { results },
      IntuneServiceClient.intunePkiConnectorRequestConfig(this.intuneAccessToken)
    );

    if (data?.value === false) {
      throw new RuleViolationError({ message: "Microsoft Intune did not accept the certificate revocation results." });
    }
  }
}
