import { AxiosError, AxiosRequestConfig } from "axios";
import { XMLParser } from "fast-xml-parser";
import RE2 from "re2";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { delay } from "@app/lib/delay";
import { safeRequest } from "@app/lib/validator";
import { getSharedHttpsAgent } from "@app/lib/validator/safe-request";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { PaloAltoNetworksConnectionMethod } from "../../models/providers/palo-alto-networks/palo-alto-networks-connection-enums";
import { TPaloAltoNetworksConnection } from "../../models/providers/palo-alto-networks/palo-alto-networks-connection-types";
import { describePanOsError, PanOsApiError } from "./errors";

const PAN_OS_DEFAULT_PORT = 443;
const PAN_OS_REQUEST_TIMEOUT_MS = 60_000;
const PAN_OS_JOB_POLL_INTERVAL_MS = 3_000;
const PAN_OS_JOB_TIMEOUT_MS = 15 * 60_000;
const NO_CHANGES_PATTERN = new RE2("no changes to commit|same as the previous commit", "i");
const JOB_ID_PATTERN = new RE2("^\\d+$");

export const PAN_OS_LOCALHOST_ENTRY = "entry[@name='localhost.localdomain']";

type TPaloAltoNetworksCredentials = TPaloAltoNetworksConnection["credentials"];

type TRequestFn = <R>(requestCfg: AxiosRequestConfig) => Promise<R>;

const panOsXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  isArray: (tagName) => ["entry", "member", "line"].includes(tagName)
});

type TPanOsXmlNode = Record<string, unknown>;

type TPanOsResponse = {
  "@_status"?: string;
  result?: TPanOsXmlNode;
  msg?: unknown;
};

type TPanOsJob = {
  status: string;
  result: string;
  details: string[];
  devices: Array<{ name: string; result: string; details: string[] }>;
};

const collectText = (node: unknown): string[] => {
  if (node === undefined || node === null) return [];
  if (typeof node === "string") return [node.trim()].filter(Boolean);
  if (Array.isArray(node)) return node.flatMap(collectText);
  if (typeof node === "object") {
    return Object.entries(node)
      .filter(([key]) => !key.startsWith("@_"))
      .flatMap(([, value]) => collectText(value));
  }
  return [];
};

const parsePanOsResponse = (xml: string): TPanOsResponse => {
  const parsed = panOsXmlParser.parse(xml) as { response?: TPanOsResponse };
  if (!parsed?.response) {
    throw new PanOsApiError(
      "Received an unexpected response from PAN-OS. Verify the hostname and port point to the management interface."
    );
  }
  return parsed.response;
};

export const getEntries = (node: unknown): TPanOsXmlNode[] =>
  (node as { entry?: TPanOsXmlNode[] } | undefined)?.entry ?? [];

const getResponseMessage = (response: TPanOsResponse) =>
  collectText(response.msg ?? (response.result as TPanOsXmlNode | undefined)?.msg ?? response.result).join(" ");

export const paloAltoNetworksConnectionOption = () => {
  return {
    name: "Palo Alto Networks" as const,
    app: AppConnectionProvider.PaloAltoNetworks as const,
    methods: Object.values(PaloAltoNetworksConnectionMethod) as [PaloAltoNetworksConnectionMethod.BasicAuth]
  };
};

const createPanOsSession = async (credentials: TPaloAltoNetworksCredentials, makeRequest: TRequestFn) => {
  const send = async (data: URLSearchParams | FormData, headers: Record<string, string>, query?: URLSearchParams) => {
    let xml: string;
    try {
      xml = await makeRequest<string>({
        method: "POST",
        url: query ? `/api/?${query.toString()}` : "/api/",
        data,
        headers,
        responseType: "text",
        timeout: PAN_OS_REQUEST_TIMEOUT_MS
      });
    } catch (error) {
      if (error instanceof AxiosError && typeof error.response?.data === "string" && error.response.data) {
        xml = error.response.data;
      } else {
        throw error;
      }
    }

    const response = parsePanOsResponse(xml);
    if (response["@_status"] !== "success") {
      throw new PanOsApiError(getResponseMessage(response) || "PAN-OS rejected the request");
    }
    return response;
  };

  const keygenResponse = await send(
    new URLSearchParams({ type: "keygen", user: credentials.username, password: credentials.password }),
    { "Content-Type": "application/x-www-form-urlencoded" }
  );
  const apiKey = collectText((keygenResponse.result as { key?: unknown } | undefined)?.key)[0];
  if (!apiKey) {
    throw new PanOsApiError("PAN-OS did not return an API key for these credentials");
  }

  const call = (params: Record<string, string>) =>
    send(new URLSearchParams(params), {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-PAN-KEY": apiKey
    });

  const op = async (cmd: string) => (await call({ type: "op", cmd })).result ?? {};

  const getConfigNode = async (xpath: string) => (await call({ type: "config", action: "get", xpath })).result ?? {};

  const parseJob = (node: unknown): TPanOsJob => {
    const job = ((node as { job?: TPanOsXmlNode[] | TPanOsXmlNode })?.job ?? {}) as TPanOsXmlNode;
    const jobNode = (Array.isArray(job) ? job[0] : job) as TPanOsXmlNode;
    const deviceEntries = getEntries(jobNode.devices).map((entry) => ({
      name: String(entry.devicename ?? entry["serial-no"] ?? entry["@_name"] ?? "unknown"),
      result: String(entry.result ?? ""),
      details: collectText(entry.details)
    }));
    return {
      status: String(jobNode.status ?? ""),
      result: String(jobNode.result ?? ""),
      details: collectText(jobNode.details),
      devices: deviceEntries
    };
  };

  const waitForJob = async (jobId: string): Promise<TPanOsJob> => {
    const deadline = Date.now() + PAN_OS_JOB_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const job = parseJob(await op(`<show><jobs><id>${jobId}</id></jobs></show>`));
      if (job.status === "FIN" && !job.devices.some((device) => device.result === "PEND")) {
        return job;
      }
      await delay(PAN_OS_JOB_POLL_INTERVAL_MS);
    }
    throw new PanOsApiError(`PAN-OS job ${jobId} did not finish within ${PAN_OS_JOB_TIMEOUT_MS / 60_000} minutes`);
  };

  const startCommit = async (params: Record<string, string>): Promise<string | undefined> => {
    const response = await call({ type: "commit", ...params });
    const jobId = collectText((response.result as { job?: unknown } | undefined)?.job)[0];
    if (jobId && JOB_ID_PATTERN.test(jobId)) return jobId;
    if (NO_CHANGES_PATTERN.test(getResponseMessage(response))) return undefined;
    throw new PanOsApiError(`PAN-OS did not return a commit job: ${getResponseMessage(response)}`);
  };

  return {
    username: credentials.username,
    op,
    getConfig: getConfigNode,
    editConfig: (xpath: string, element: string) => call({ type: "config", action: "edit", xpath, element }),
    deleteConfig: (xpath: string) => call({ type: "config", action: "delete", xpath }),
    importFile: (params: Record<string, string>, fileName: string, content: string) => {
      const form = new FormData();
      form.append("file", new Blob([content], { type: "application/x-pem-file" }), fileName);
      return send(form, { "X-PAN-KEY": apiKey }, new URLSearchParams(params));
    },
    startCommit,
    waitForJob
  };
};

export type TPanOsSession = Awaited<ReturnType<typeof createPanOsSession>>;

export const isPanorama = async (client: TPanOsSession) => {
  const result = await client.op("<show><system><info></info></system></show>");
  const model = collectText((result.system as TPanOsXmlNode | undefined)?.model)[0] ?? "";
  return model === "Panorama" || model.startsWith("M-");
};

const getEntryNames = (node: unknown): string[] =>
  getEntries(node)
    .map((entry) => String(entry["@_name"] ?? ""))
    .filter(Boolean);

export const listPanoramaTemplates = async (client: TPanOsSession) => {
  const result = await client.getConfig(`/config/devices/${PAN_OS_LOCALHOST_ENTRY}/template`);
  return getEntryNames(result.template);
};

export const getConfigRoot = (template?: string) =>
  template ? `/config/devices/${PAN_OS_LOCALHOST_ENTRY}/template/entry[@name='${template}']/config` : "/config";

export const listSslTlsServiceProfiles = async (client: TPanOsSession, template?: string) => {
  const root = getConfigRoot(template);
  const [sharedResult, vsysResult] = await Promise.all([
    client.getConfig(`${root}/shared/ssl-tls-service-profile`),
    client.getConfig(`${root}/devices/${PAN_OS_LOCALHOST_ENTRY}/vsys`)
  ]);

  const profiles: Array<{ name: string; vsys: string | null }> = getEntryNames(
    sharedResult["ssl-tls-service-profile"]
  ).map((name) => ({ name, vsys: null }));

  getEntries(vsysResult.vsys).forEach((vsys) => {
    getEntryNames(vsys["ssl-tls-service-profile"]).forEach((name) =>
      profiles.push({ name, vsys: String(vsys["@_name"]) })
    );
  });

  return profiles;
};

export const listCertificatesWithPrivateKey = async (client: TPanOsSession, template?: string) => {
  const root = getConfigRoot(template);
  const [sharedResult, vsysResult] = await Promise.all([
    client.getConfig(`${root}/shared/certificate`),
    client.getConfig(`${root}/devices/${PAN_OS_LOCALHOST_ENTRY}/vsys`)
  ]);
  const withPrivateKey = (certificates: unknown, vsys: string | null) =>
    getEntries(certificates)
      .filter((entry) => entry["private-key"] !== undefined)
      .map((entry) => ({ name: String(entry["@_name"]), vsys }));

  return [
    ...withPrivateKey(sharedResult.certificate, null),
    ...getEntries(vsysResult.vsys).flatMap((vsys) => withPrivateKey(vsys.certificate, String(vsys["@_name"])))
  ];
};

type TPaloAltoNetworksClientDeps = {
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

/** Talks to a PAN-OS firewall or Panorama management interface as one connection, through its gateway when it has one. */
export class PaloAltoNetworksClient {
  constructor(
    private readonly connection: Pick<TPaloAltoNetworksConnection, "credentials" | "gatewayId" | "gatewayPoolId">,
    private readonly deps: TPaloAltoNetworksClientDeps
  ) {}

  async validateCredentials() {
    try {
      await this.withSession(isPanorama);
    } catch (error: unknown) {
      throw new RuleViolationError({
        message: `Unable to validate connection: ${describePanOsError(error)}`
      });
    }

    return this.connection.credentials;
  }

  /** Logs in with the connection's credentials and runs `operation` against that API session. */
  async withSession<T>(operation: (session: TPanOsSession) => Promise<T>): Promise<T> {
    const { gatewayRoutingService } = this.deps;
    const { connection } = this;

    const gatewayId = gatewayRoutingService
      ? await gatewayRoutingService.resolveEffectiveGatewayId({
          gatewayId: connection.gatewayId,
          gatewayPoolId: connection.gatewayPoolId
        })
      : (connection.gatewayId ?? null);

    return this.execute(gatewayId, async (makeRequest) =>
      operation(await createPanOsSession(connection.credentials, makeRequest))
    );
  }

  private async execute<T>(gatewayId: string | null, operation: (makeRequest: TRequestFn) => Promise<T>): Promise<T> {
    const { gatewayConnectionService } = this.deps;
    const { credentials } = this.connection;
    const { hostname } = credentials;
    const port = credentials.port ?? PAN_OS_DEFAULT_PORT;

    if (gatewayId) {
      if (!gatewayConnectionService) {
        throw new RuleViolationError({ message: getMissingGatewayMessage(gatewayId) });
      }

      const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
        gatewayId,
        targetHost: hostname,
        targetPort: port
      });

      if (!platformConnectionDetails) {
        throw new RuleViolationError({ message: getMissingGatewayMessage(gatewayId) });
      }

      return gatewayConnectionService.withProxy(
        async (proxyPort) => {
          const httpsAgent = getSharedHttpsAgent({
            servername: hostname,
            ca: credentials.sslCertificate,
            rejectUnauthorized: credentials.sslRejectUnauthorized ?? true
          });

          return operation(async <R>(requestCfg: AxiosRequestConfig) => {
            const resp = await request.request<R>({
              ...requestCfg,
              url: `https://localhost:${proxyPort}${requestCfg.url}`,
              headers: { ...requestCfg.headers, Host: hostname },
              httpsAgent,
              maxRedirects: 0
            });
            return resp.data;
          });
        },
        {
          protocol: GatewayProxyProtocol.Tcp,
          ...platformConnectionDetails
        }
      );
    }

    return operation(async <R>(requestCfg: AxiosRequestConfig) => {
      const resp = await safeRequest.request<R>({
        ...requestCfg,
        url: `https://${hostname}:${port}${requestCfg.url}`,
        ca: credentials.sslCertificate,
        rejectUnauthorized: credentials.sslRejectUnauthorized,
        servername: hostname,
        allowPrivateIps: getConfig().ALLOW_INTERNAL_IP_CONNECTIONS
      });
      return resp.data;
    });
  }
}
