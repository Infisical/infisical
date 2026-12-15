import { AxiosRequestConfig, isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger, sanitizeUrlForLog } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { PowerDnsConnectionMethod } from "../../models/providers/powerdns/powerdns-connection-enums";
import {
  TPowerDnsConnectionConfig,
  TPowerDnsRrset,
  TPowerDnsZone
} from "../../models/providers/powerdns/powerdns-connection-types";
import { gatewayHttpRequest, resolveRequestGatewayId, TGatewayRequestDeps } from "../shared-gateway/gateway-request";
import { powerDnsErrorMessage } from "./errors";

const POWERDNS_DEFAULT_SERVER_ID = "localhost";
export const POWERDNS_REQUEST_TIMEOUT_MS = 30_000;
const POWERDNS_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

type TPowerDnsRequest = {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  data?: unknown;
  params?: Record<string, string>;
};

export const powerDnsConnectionOption = () => {
  return {
    name: "PowerDNS" as const,
    app: AppConnectionProvider.PowerDns as const,
    methods: Object.values(PowerDnsConnectionMethod) as [PowerDnsConnectionMethod.ApiKey]
  };
};

export const powerDnsApiUrl = (apiUrl: string, path: string, serverId?: string) =>
  `${removeTrailingSlash(apiUrl)}/api/v1/servers/${encodeURIComponent(serverId || POWERDNS_DEFAULT_SERVER_ID)}${path}`;

const toLoggableError = (error: unknown) => {
  if (isAxiosError(error)) {
    return {
      name: error.name,
      code: error.code,
      status: error.response?.status,
      message: error.message,
      url: error.config?.url ? sanitizeUrlForLog(error.config.url) : undefined,
      stack: error.stack
    };
  }

  if (error instanceof Error) return { name: error.name, message: error.message, stack: error.stack };

  return { message: String(error) };
};

/** Talks to one PowerDNS server's HTTP API, directly or through the connection's gateway. */
export class PowerDnsClient {
  constructor(
    private readonly connection: Pick<TPowerDnsConnectionConfig, "credentials" | "gatewayId" | "gatewayPoolId">,
    private readonly deps: TGatewayRequestDeps = {}
  ) {}

  async listZones(): Promise<TPowerDnsZone[]> {
    try {
      const zones = await this.request<{ id: string; name: string }[]>({ method: "GET", path: "/zones" });

      if (!Array.isArray(zones)) return [];

      return zones.filter((zone) => zone.id && zone.name).map((zone) => ({ id: zone.id, name: zone.name }));
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(toLoggableError(error), "Failed to list PowerDNS zones");
      throw new RuleViolationError({
        message: `Failed to list PowerDNS zones: ${powerDnsErrorMessage(error, "verify the API URL and API key")}`
      });
    }
  }

  async getZoneRrset({
    zoneId,
    name,
    type
  }: {
    zoneId: string;
    name: string;
    type: string;
  }): Promise<TPowerDnsRrset | undefined> {
    try {
      const zone = await this.request<{ rrsets?: TPowerDnsRrset[] }>({
        method: "GET",
        path: `/zones/${encodeURIComponent(zoneId)}`,
        params: { rrset_name: name, rrset_type: type }
      });

      return zone.rrsets?.find((rrset) => rrset.name === name && rrset.type === type);
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(toLoggableError(error), `Failed to read PowerDNS zone [zoneId=${zoneId}] [name=${name}]`);
      throw new Error(`Failed to read PowerDNS zone '${zoneId}': ${powerDnsErrorMessage(error, "unknown error")}`);
    }
  }

  async patchZoneRrsets({
    zoneId,
    rrsets
  }: {
    zoneId: string;
    rrsets: (TPowerDnsRrset & { changetype: "REPLACE" | "DELETE" })[];
  }): Promise<void> {
    try {
      await this.request({ method: "PATCH", path: `/zones/${encodeURIComponent(zoneId)}`, data: { rrsets } });
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(toLoggableError(error), `Failed to update PowerDNS records [zoneId=${zoneId}]`);
      throw new Error(
        `Failed to update PowerDNS records in zone '${zoneId}': ${powerDnsErrorMessage(error, "unknown error")}`
      );
    }
  }

  async validateCredentials() {
    try {
      await this.request({ method: "GET", path: "/zones" });
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(toLoggableError(error), "Failed to validate PowerDNS connection credentials");
      throw new RuleViolationError({
        message: `Unable to validate PowerDNS connection: ${powerDnsErrorMessage(error, "verify the API URL and API key")}`
      });
    }

    return this.connection.credentials;
  }

  private async request<T>({ method, path, data, params }: TPowerDnsRequest): Promise<T> {
    const { credentials, gatewayId: directGatewayId, gatewayPoolId } = this.connection;
    const { apiUrl, apiKey, serverId, sslCertificate, sslRejectUnauthorized } = credentials;
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;

    const gatewayId = await resolveRequestGatewayId(
      "PowerDNS",
      { gatewayId: directGatewayId, gatewayPoolId },
      { gatewayConnectionService, gatewayRoutingService }
    );

    const url = new URL(powerDnsApiUrl(apiUrl, path, serverId));
    const headers = {
      "X-API-Key": apiKey,
      Accept: "application/json",
      ...(data !== undefined && { "Content-Type": "application/json" })
    };

    const baseRequestConfig: AxiosRequestConfig = {
      method,
      params,
      ...(data !== undefined && { data }),
      timeout: POWERDNS_REQUEST_TIMEOUT_MS,
      maxContentLength: POWERDNS_MAX_RESPONSE_BYTES,
      maxBodyLength: POWERDNS_MAX_RESPONSE_BYTES
    };

    return gatewayHttpRequest<T>(
      {
        providerName: "PowerDNS",
        gatewayId,
        url,
        config: { ...baseRequestConfig, headers },
        tls: { ca: sslCertificate, rejectUnauthorized: sslRejectUnauthorized }
      },
      gatewayConnectionService
    );
  }
}
