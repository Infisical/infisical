import { AxiosError } from "axios";
import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ZabbixConnectionMethod } from "../../models/providers/zabbix/zabbix-connection-enums";
import {
  TZabbixConnectionConfig,
  TZabbixHost,
  TZabbixHostListResponse
} from "../../models/providers/zabbix/zabbix-connection-types";

const TRAILING_SLASH_REGEX = new RE2("/+$");

export const zabbixConnectionOption = () => {
  return {
    name: "Zabbix" as const,
    app: AppConnectionProvider.Zabbix as const,
    methods: Object.values(ZabbixConnectionMethod) as [ZabbixConnectionMethod.ApiToken]
  };
};

/** Talks to a Zabbix instance's JSON-RPC API with one connection's API token. */
export class ZabbixClient {
  constructor(private readonly connection: Pick<TZabbixConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { apiToken, instanceUrl } = this.connection.credentials;
    await blockLocalAndPrivateIpAddresses(instanceUrl);

    try {
      const apiUrl = `${instanceUrl.replace(TRAILING_SLASH_REGEX, "")}/api_jsonrpc.php`;

      const payload = {
        jsonrpc: "2.0",
        method: "authentication.get",
        params: {
          output: "extend"
        },
        id: 1
      };

      const response: { data: { error?: { message: string }; result?: string } } = await safeRequest.post(
        apiUrl,
        payload,
        {
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiToken}`
          }
        }
      );

      if (response.data.error) {
        throw new RuleViolationError({
          message: response.data.error.message
        });
      }

      return this.connection.credentials;
    } catch (error) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to connect to Zabbix instance: ${error.message}`
        });
      }
      throw error;
    }
  }

  async listHosts(): Promise<TZabbixHost[]> {
    const { apiToken, instanceUrl } = this.connection.credentials;
    await blockLocalAndPrivateIpAddresses(instanceUrl);

    try {
      const apiUrl = `${instanceUrl.replace(TRAILING_SLASH_REGEX, "")}/api_jsonrpc.php`;

      const payload = {
        jsonrpc: "2.0",
        method: "host.get",
        params: {
          output: ["hostid", "host"],
          sortfield: "host",
          sortorder: "ASC"
        },
        id: 1
      };

      const response: { data: TZabbixHostListResponse } = await safeRequest.post(apiUrl, payload, {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiToken}`
        }
      });

      return response.data.result
        ? response.data.result.map((host) => ({
            hostId: host.hostid,
            host: host.host
          }))
        : [];
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }
  }
}
