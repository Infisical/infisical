import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DNSMadeEasyConnectionMethod } from "../../models/providers/dns-made-easy/dns-made-easy-connection-enum";
import {
  TDNSMadeEasyConnectionConfig,
  TDNSMadeEasyZone
} from "../../models/providers/dns-made-easy/dns-made-easy-connection-types";

interface DNSMadeEasyApiResponse {
  totalRecords: number;
  totalPages: number;
  data: Array<{
    id: number;
    name: string;
    type: string;
    value: string;
  }>;
  page: number;
}

export const dnsMadeEasyUrl = (path: string) => {
  const appCfg = getConfig();
  return `${appCfg.DNS_MADE_EASY_SANDBOX_ENABLED ? IntegrationUrls.DNS_MADE_EASY_SANDBOX_API_URL : IntegrationUrls.DNS_MADE_EASY_API_URL}${path}`;
};

export const dnsMadeEasyAuthHeaders = (
  apiKey: string,
  secretKey: string,
  currentDate?: Date
): Record<string, string> => {
  // Format date as "Day, DD Mon YYYY HH:MM:SS GMT" (e.g., "Mon, 01 Jan 2024 12:00:00 GMT")
  const requestDate = (currentDate ?? new Date()).toUTCString();

  // Generate HMAC-SHA1 signature
  const hmac = crypto.nativeCrypto.createHmac("sha1", secretKey);
  hmac.update(requestDate);
  const hmacSignature = hmac.digest("hex");

  return {
    "x-dnsme-apiKey": apiKey,
    "x-dnsme-hmac": hmacSignature,
    "x-dnsme-requestDate": requestDate
  };
};

export const dnsMadeEasyConnectionOption = () => {
  return {
    name: "DNS Made Easy" as const,
    app: AppConnectionProvider.DNSMadeEasy as const,
    methods: Object.values(DNSMadeEasyConnectionMethod) as [DNSMadeEasyConnectionMethod.APIKeySecret]
  };
};

/** Talks to the DNS Made Easy API with one connection's API key and secret. */
export class DnsMadeEasyClient {
  constructor(private readonly connection: Pick<TDNSMadeEasyConnectionConfig, "method" | "credentials">) {}

  async listZones(): Promise<TDNSMadeEasyZone[]> {
    const { apiKey, secretKey } = this.apiKeySecretCredentials;

    try {
      const allZones: TDNSMadeEasyZone[] = [];
      let currentPage = 0;
      let totalPages = 1;

      // Fetch all pages of zones
      while (currentPage < totalPages) {
        // eslint-disable-next-line no-await-in-loop
        const resp = await request.get<DNSMadeEasyApiResponse>(dnsMadeEasyUrl("/V2.0/dns/managed/"), {
          headers: {
            ...dnsMadeEasyAuthHeaders(apiKey, secretKey),
            Accept: "application/json"
          },
          params: {
            page: currentPage
          }
        });

        if (resp.data?.data) {
          // Map the API response to TDNSMadeEasyZone format
          const zones = resp.data.data.map((zone) => ({
            id: String(zone.id),
            name: zone.name
          }));
          allZones.push(...zones);

          // Update pagination info
          totalPages = resp.data.totalPages || 1;
          currentPage += 1;
        } else {
          break;
        }
      }

      return allZones;
    } catch (error: unknown) {
      logger.error(error, "Error listing DNS Made Easy zones");
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          message: `Failed to list DNS Made Easy zones: ${error.response?.data?.error?.[0] || error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to list DNS Made Easy zones"
      });
    }
  }

  async listRecords(options: {
    zoneId: string;
    type?: string;
    name?: string;
  }): Promise<DNSMadeEasyApiResponse["data"]> {
    const { apiKey, secretKey } = this.apiKeySecretCredentials;
    const { zoneId, type, name } = options;

    try {
      const allRecords: DNSMadeEasyApiResponse["data"] = [];
      let currentPage = 0;
      let totalPages = 1;

      // Fetch all pages of records
      while (currentPage < totalPages) {
        // Build query parameters
        const queryParams: Record<string, string | number> = {};
        if (type) {
          queryParams.type = type;
        }
        if (name) {
          queryParams.recordName = name;
        }
        queryParams.page = currentPage;

        // eslint-disable-next-line no-await-in-loop
        const resp = await request.get<DNSMadeEasyApiResponse>(
          dnsMadeEasyUrl(`/V2.0/dns/managed/${encodeURIComponent(zoneId)}/records`),
          {
            headers: {
              ...dnsMadeEasyAuthHeaders(apiKey, secretKey),
              Accept: "application/json"
            },
            params: queryParams
          }
        );

        if (resp.data?.data) {
          allRecords.push(...resp.data.data);

          // Update pagination info
          totalPages = resp.data.totalPages || 1;
          currentPage += 1;
        } else {
          break;
        }
      }

      return allRecords;
    } catch (error: unknown) {
      logger.error(error, "Error listing DNS Made Easy records");
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          message: `Failed to list DNS Made Easy records: ${error.response?.data?.error?.[0] || error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to list DNS Made Easy records"
      });
    }
  }

  async validateCredentials() {
    const { apiKey, secretKey } = this.apiKeySecretCredentials;

    try {
      const resp = await request.get(dnsMadeEasyUrl("/V2.0/dns/managed/"), {
        headers: {
          ...dnsMadeEasyAuthHeaders(apiKey, secretKey),
          Accept: "application/json"
        }
      });
      if (resp.status !== 200) {
        throw new RuleViolationError({
          message: "Unable to validate connection: Invalid API credentials provided."
        });
      }
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          message: `Failed to validate credentials: ${error.response?.data?.error?.[0] || error.message || "Unknown error"}`
        });
      }
      logger.error(error, "Error validating DNS Made Easy connection credentials");
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    return this.connection.credentials;
  }

  private get apiKeySecretCredentials() {
    if (this.connection.method !== DNSMadeEasyConnectionMethod.APIKeySecret) {
      throw new RuleViolationError({ message: "Unsupported DNS Made Easy connection method" });
    }

    return this.connection.credentials;
  }
}
