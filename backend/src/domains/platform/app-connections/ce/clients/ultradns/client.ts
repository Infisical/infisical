import { AxiosError, AxiosInstance } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { createRequestClient } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  UltraDNSConnectionMethod,
  UltraDNSEnvironment
} from "../../models/providers/ultradns/ultradns-connection-enum";
import { TUltraDNSConnectionConfig, TUltraDNSZone } from "../../models/providers/ultradns/ultradns-connection-types";
import { ultraDnsErrorMessage } from "./errors";

type TUltraDNSZoneListResponse = {
  zones?: { properties: { name: string; type: string } }[];
  cursorInfo?: { next?: string };
};

const ZONE_PAGE_SIZE = 1000;
const MAX_ZONE_PAGES = 100;

export const ULTRADNS_REQUEST_TIMEOUT_MS = 10_000;

export const ultraDnsRequest = createRequestClient({ timeout: ULTRADNS_REQUEST_TIMEOUT_MS });

export const ultraDnsSingleAttemptRequest = createRequestClient(
  { timeout: ULTRADNS_REQUEST_TIMEOUT_MS },
  { retries: 0 }
);

export const ultraDnsUrl = (environment: UltraDNSEnvironment, path: string) => {
  const baseUrl =
    environment === UltraDNSEnvironment.Test ? IntegrationUrls.ULTRADNS_TEST_API_URL : IntegrationUrls.ULTRADNS_API_URL;
  return `${baseUrl}${path}`;
};

export const ultraDnsConnectionOption = () => {
  return {
    name: "UltraDNS" as const,
    app: AppConnectionProvider.UltraDNS as const,
    methods: Object.values(UltraDNSConnectionMethod) as [UltraDNSConnectionMethod.UsernamePassword]
  };
};

/** Talks to the UltraDNS API as one connection's user. */
export class UltraDnsClient {
  constructor(private readonly connection: Pick<TUltraDNSConnectionConfig, "method" | "credentials">) {}

  async getAccessToken(client: AxiosInstance = ultraDnsRequest) {
    const { environment, username, password } = this.connection.credentials;

    const { data } = await client.post<{ accessToken: string }>(
      ultraDnsUrl(environment, "/v1/authorization/token"),
      new URLSearchParams({ grant_type: "password", username, password }).toString(),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        }
      }
    );

    return data.accessToken;
  }

  async listZones(): Promise<TUltraDNSZone[]> {
    this.assertSupportedMethod();

    const { environment } = this.connection.credentials;

    try {
      const accessToken = await this.getAccessToken();

      const zones: TUltraDNSZone[] = [];
      let cursor: string | undefined;

      for (let page = 0; page < MAX_ZONE_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await ultraDnsRequest.get<TUltraDNSZoneListResponse>(ultraDnsUrl(environment, "/v3/zones"), {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: "application/json"
          },
          params: {
            q: "zone_type:PRIMARY",
            limit: ZONE_PAGE_SIZE,
            ...(cursor ? { cursor } : {})
          }
        });

        zones.push(...(data.zones ?? []).map((zone) => ({ id: zone.properties.name, name: zone.properties.name })));

        cursor = data.cursorInfo?.next;
        if (!cursor) return zones;
      }

      logger.warn({ zoneCount: zones.length }, "Stopped listing UltraDNS zones after reaching the page limit");
      return zones;
    } catch (error) {
      logger.error(error, "Error listing UltraDNS zones");
      throw new RuleViolationError({ message: `Failed to list UltraDNS zones: ${ultraDnsErrorMessage(error)}` });
    }
  }

  async validateCredentials() {
    this.assertSupportedMethod();

    const { environment } = this.connection.credentials;

    try {
      const accessToken = await this.getAccessToken();

      await ultraDnsRequest.get(ultraDnsUrl(environment, "/v3/zones"), {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json"
        },
        params: { limit: 1 }
      });
    } catch (error) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({ message: `Failed to validate credentials: ${ultraDnsErrorMessage(error)}` });
      }
      logger.error(error, "Error validating UltraDNS connection credentials");
      throw new RuleViolationError({ message: "Unable to validate connection: verify credentials" });
    }

    return this.connection.credentials;
  }

  private assertSupportedMethod() {
    if (this.connection.method !== UltraDNSConnectionMethod.UsernamePassword) {
      throw new RuleViolationError({ message: "Unsupported UltraDNS connection method" });
    }
  }
}
