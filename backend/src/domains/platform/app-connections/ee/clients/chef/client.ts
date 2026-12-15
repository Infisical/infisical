import { AxiosError, AxiosRequestConfig, AxiosResponse } from "axios";
import crypto from "crypto";
import https from "https";

import { RuleViolationError } from "@app/domains/lib/errors";
import { GatewayProxyProtocol, TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { TChefDataBagItemContent } from "@app/ee/services/secret-sync/chef/chef-sync-types";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { ChefConnectionMethod } from "../../models/providers/chef/chef-connection-enums";
import { TChefConnection, TChefDataBag, TChefDataBagItem } from "../../models/providers/chef/chef-connection-types";

type TChefGatewayConnectionService = Pick<
  TGatewayConnectionService,
  "getPlatformConnectionDetailsByGatewayId" | "withProxy"
>;

const CHEF_REQUEST_TIMEOUT_MS = 30_000;
const CHEF_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

const chefServerUrl = (serverUrl?: string) => {
  return serverUrl ? removeTrailingSlash(serverUrl) : IntegrationUrls.CHEF_API_URL;
};

const buildSecureUrl = (baseUrl: string, path: string): string => {
  try {
    const url = new URL(path, baseUrl);
    return url.toString();
  } catch (error) {
    throw new RuleViolationError({
      message: "Invalid URL construction parameters"
    });
  }
};

// Helper to ensure private key is in proper PEM format
const formatPrivateKey = (key: string): string => {
  let formattedKey = key.trim();

  // Ensure proper line breaks in PEM format (handle escaped newlines)
  formattedKey = formattedKey.replace(/\\n/g, "\n");

  // Remove any extra whitespace between lines
  formattedKey = formattedKey.replace(/\n\s+/g, "\n");

  // If key doesn't have headers, add PKCS#1 RSA headers
  if (!formattedKey.includes("BEGIN")) {
    formattedKey = `-----BEGIN RSA PRIVATE KEY-----\n${formattedKey}\n-----END RSA PRIVATE KEY-----`;
  }

  // Ensure the key has proper line breaks after headers and before footers
  formattedKey = formattedKey.replace(/(-----BEGIN[^-]+-----)\s*/g, "$1\n").replace(/\s*(-----END[^-]+-----)/g, "\n$1");

  // Remove any duplicate newlines
  formattedKey = formattedKey.replace(/\n{3,}/g, "\n\n");

  return formattedKey;
};

const chefAuthHeaders = (
  method: string,
  path: string,
  body: string,
  userId: string,
  privateKey: string,
  apiVersion: "1.0" | "1.3" = "1.3"
) => {
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z"); // Remove milliseconds from timestamp

  // Calculate content hash based on version
  let contentHash: string;
  if (apiVersion === "1.3") {
    contentHash = crypto.createHash("sha256").update(body).digest("base64");
  } else {
    contentHash = crypto.createHash("sha1").update(body).digest("base64");
  }

  // Build canonical request based on version
  let canonicalRequest: string;
  if (apiVersion === "1.3") {
    canonicalRequest = [
      `Method:${method}`,
      `Path:${path}`,
      `X-Ops-Content-Hash:${contentHash}`,
      "X-Ops-Sign:version=1.3",
      `X-Ops-Timestamp:${timestamp}`,
      `X-Ops-UserId:${userId}`,
      "X-Ops-Server-API-Version:1"
    ].join("\n");
  } else {
    const hashedPath = crypto.createHash("sha1").update(path).digest("base64");
    canonicalRequest = [
      `Method:${method}`,
      `Hashed Path:${hashedPath}`,
      `X-Ops-Content-Hash:${contentHash}`,
      `X-Ops-Timestamp:${timestamp}`,
      `X-Ops-UserId:${userId}`
    ].join("\n");
  }

  // Format the private key properly
  const formattedKey = formatPrivateKey(privateKey);

  // Sign the canonical request
  const sign = crypto.createSign(apiVersion === "1.3" ? "RSA-SHA256" : "RSA-SHA1");
  sign.update(canonicalRequest);
  const signature = sign.sign(formattedKey, "base64");

  // Split signature into 60-character chunks
  const authHeaders: Record<string, string> = {};
  const signatureLines = signature.match(/.{1,60}/g) || [];
  signatureLines.forEach((line, index) => {
    authHeaders[`X-Ops-Authorization-${index + 1}`] = line;
  });

  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Chef-Version": "14.0.0",
    "X-Ops-Timestamp": timestamp,
    "X-Ops-UserId": userId,
    "X-Ops-Sign": apiVersion === "1.3" ? "version=1.3" : "algorithm=sha1;version=1.0",
    "X-Ops-Content-Hash": contentHash,
    ...(apiVersion === "1.3" && { "X-Ops-Server-API-Version": "1" }),
    ...authHeaders
  };
};

const requestWithChefGateway = async <T>(
  gatewayId: string | null | undefined,
  gatewayConnectionService: TChefGatewayConnectionService | undefined,
  requestConfig: AxiosRequestConfig
): Promise<AxiosResponse<T>> => {
  const url = new URL(requestConfig.url as string);

  if (gatewayId && gatewayConnectionService) {
    await blockLocalAndPrivateIpAddresses(url.toString(), true);

    const targetHost = url.hostname;
    // port is an empty string when the URL uses the protocol's default port (443 for https, 80 for http)
    // eslint-disable-next-line no-nested-ternary
    const targetPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;

    const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost,
      targetPort
    });

    if (!platformConnectionDetails) {
      throw new RuleViolationError({ message: "Unable to connect to gateway, no platform connection details found" });
    }

    return gatewayConnectionService.withProxy(
      async (proxyPort) => {
        const isHttps = url.protocol === "https:";
        url.host = `localhost:${proxyPort}`;

        const finalRequestConfig: AxiosRequestConfig = {
          ...requestConfig,
          url: url.toString(),
          headers: {
            ...requestConfig.headers,
            Host: targetHost
          },
          timeout: CHEF_REQUEST_TIMEOUT_MS,
          maxContentLength: CHEF_MAX_RESPONSE_BYTES,
          maxBodyLength: CHEF_MAX_RESPONSE_BYTES,
          ...(isHttps && {
            httpsAgent: new https.Agent({
              ...getTlsServerNameOptions(targetHost)
            })
          })
        };

        return request.request<T>(finalRequestConfig);
      },
      {
        protocol: GatewayProxyProtocol.Tcp,
        ...platformConnectionDetails
      }
    );
  }

  // safeRequest validates the URL and pins the connection to the validated IPs,
  // closing the DNS rebinding window between SSRF validation and connect
  return safeRequest.request<T>({
    ...requestConfig,
    url: requestConfig.url as string,
    allowPrivateIps: getConfig().ALLOW_INTERNAL_IP_CONNECTIONS,
    timeout: CHEF_REQUEST_TIMEOUT_MS,
    maxContentLength: CHEF_MAX_RESPONSE_BYTES,
    maxBodyLength: CHEF_MAX_RESPONSE_BYTES
  });
};

export const chefConnectionOption = () => {
  return {
    name: "Chef" as const,
    app: AppConnectionProvider.Chef as const,
    methods: Object.values(ChefConnectionMethod) as [ChefConnectionMethod.UserKey]
  };
};

type TChefClientConnection = {
  credentials: Pick<TChefConnection["credentials"], "serverUrl" | "userName" | "privateKey" | "orgName">;
  gatewayId?: string | null;
};

type TChefDataBagItemRef = { dataBagName: string; dataBagItemName: string };

const toChefError = (error: unknown, failedAction: string, fallbackMessage: string) => {
  // gatewayConnectionService.withProxy re-throws callback failures as BadRequestError, so wrap
  // both error types to preserve the Chef operation context in the message
  if (error instanceof AxiosError || isBadRequestError(error)) {
    return new RuleViolationError({
      message: `Failed to ${failedAction}: ${error.message || "Unknown error"}`
    });
  }
  return new RuleViolationError({ message: fallbackMessage });
};

export class ChefClient {
  constructor(
    private readonly connection: TChefClientConnection,
    private readonly gatewayConnectionService: TChefGatewayConnectionService | undefined
  ) {}

  private signedRequest<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, data?: TChefDataBagItemContent) {
    const { serverUrl, userName, privateKey } = this.connection.credentials;
    const body = data === undefined ? "" : JSON.stringify(data);

    return requestWithChefGateway<T>(this.connection.gatewayId, this.gatewayConnectionService, {
      method,
      url: buildSecureUrl(chefServerUrl(serverUrl), path),
      ...(data !== undefined && { data }),
      headers: chefAuthHeaders(method, path, body, userName, privateKey)
    });
  }

  private dataBagPath(...segments: string[]) {
    return [`/organizations/${this.connection.credentials.orgName}/data`, ...segments].join("/");
  }

  async validateCredentials() {
    const { credentials } = this.connection;

    try {
      await this.signedRequest("GET", `/organizations/${credentials.orgName}/users/${credentials.userName}`);
    } catch (error: unknown) {
      throw toChefError(error, "validate Chef credentials", "Unable to validate Chef connection: verify credentials");
    }

    return credentials;
  }

  async listDataBags(): Promise<TChefDataBag[]> {
    try {
      const res = await this.signedRequest<Record<string, string>>("GET", this.dataBagPath());
      return Object.keys(res.data).map((name) => ({ name }));
    } catch (error) {
      throw toChefError(error, "list Chef data bags", "Unable to list Chef data bags");
    }
  }

  async listDataBagItems(dataBagName: string): Promise<TChefDataBagItem[]> {
    try {
      const res = await this.signedRequest<Record<string, string>>("GET", this.dataBagPath(dataBagName));
      return Object.keys(res.data).map((name) => ({ name }));
    } catch (error) {
      throw toChefError(error, "list Chef data bag items", "Unable to list Chef data bag items");
    }
  }

  async getDataBagItem({ dataBagName, dataBagItemName }: TChefDataBagItemRef): Promise<TChefDataBagItemContent> {
    try {
      const res = await this.signedRequest<TChefDataBagItemContent>(
        "GET",
        this.dataBagPath(dataBagName, dataBagItemName)
      );
      return res.data;
    } catch (error) {
      throw toChefError(error, "get Chef data bag item", "Unable to get Chef data bag item");
    }
  }

  async createDataBagItem({ dataBagName, data }: { dataBagName: string; data: TChefDataBagItemContent }) {
    try {
      await this.signedRequest("POST", this.dataBagPath(dataBagName), data);
    } catch (error) {
      throw toChefError(error, "create Chef data bag item", "Unable to create Chef data bag item");
    }
  }

  async updateDataBagItem({
    dataBagName,
    dataBagItemName,
    data
  }: TChefDataBagItemRef & { data: TChefDataBagItemContent }) {
    try {
      await this.signedRequest("PUT", this.dataBagPath(dataBagName, dataBagItemName), data);
    } catch (error) {
      throw toChefError(error, "update Chef data bag item", "Unable to update Chef data bag item");
    }
  }

  async removeDataBagItem({ dataBagName, dataBagItemName }: TChefDataBagItemRef) {
    try {
      await this.signedRequest("DELETE", this.dataBagPath(dataBagName, dataBagItemName));
    } catch (error) {
      throw toChefError(error, "remove Chef data bag item", "Unable to remove Chef data bag item");
    }
  }
}
