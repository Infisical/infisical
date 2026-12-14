import { isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SentinelOneConnectionMethod } from "../../models/providers/sentinelone/sentinelone-connection-enums";
import {
  TSentinelOneAgent,
  TSentinelOneConnection,
  TSentinelOneConnectionConfig
} from "../../models/providers/sentinelone/sentinelone-connection-types";

const SENTINEL_ONE_AGENTS_PATH = "/web/api/v2.1/agents";
const SENTINEL_ONE_REQUEST_TIMEOUT_MS = 15_000;
const SENTINEL_ONE_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const SENTINEL_ONE_PAGE_SIZE = 50;
const SENTINEL_ONE_MAX_PAGES = 5;
const SENTINEL_ONE_MIN_SERIAL_LENGTH = 2;
const SENTINEL_ONE_REQUIRED_ROLE_MESSAGE =
  "The token's service user needs a role that can view endpoints, such as a custom role with Endpoints > View at Account scope";

type TSentinelOneRequestConfig = Pick<TSentinelOneConnectionConfig, "credentials">;

type TSentinelOneListResponse<T> = { data?: T[]; pagination?: { nextCursor?: string | null } };

type TRawSentinelOneAgent = Partial<TSentinelOneAgent> & {
  isDecommissioned?: boolean | null;
  isUninstalled?: boolean | null;
};

export const getSentinelOneConnectionListItem = () => ({
  name: "SentinelOne" as const,
  app: AppConnectionProvider.SentinelOne as const,
  methods: Object.values(SentinelOneConnectionMethod) as [SentinelOneConnectionMethod.ApiToken]
});

const sentinelOneRequest = async <T>(
  config: TSentinelOneRequestConfig,
  params: Record<string, string | number | boolean | undefined>
) => {
  const { data } = await safeRequest.get<T>(
    `${removeTrailingSlash(config.credentials.instanceUrl)}${SENTINEL_ONE_AGENTS_PATH}`,
    {
      params,
      headers: { Authorization: `ApiToken ${config.credentials.apiToken}`, Accept: "application/json" },
      timeout: SENTINEL_ONE_REQUEST_TIMEOUT_MS,
      maxContentLength: SENTINEL_ONE_MAX_RESPONSE_BYTES
    }
  );
  return data;
};

export const getSentinelOneErrorMessage = (error: unknown) => {
  if (isBadRequestError(error)) return error.message;
  if (isAxiosError(error)) {
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return `Couldn't reach SentinelOne: no response within ${SENTINEL_ONE_REQUEST_TIMEOUT_MS / 1000} seconds`;
    }
    const status = error.response?.status;
    if (status === 401) return "SentinelOne rejected the API token. It is invalid or expired";
    if (status === 403) return `SentinelOne denied access. ${SENTINEL_ONE_REQUIRED_ROLE_MESSAGE}`;
    if (status === 404) return "SentinelOne returned not found. Check the console URL";
    if (status === 429) return "SentinelOne is rate limiting requests, try again shortly";
    if (status) return `SentinelOne responded with status ${status}`;
    if (error.code) return `Couldn't reach SentinelOne (${error.code})`;
  }
  return "Couldn't reach SentinelOne";
};

const normalizeSerial = (serial: string) => serial.trim().toUpperCase();

// The API only filters serials by substring and splits on commas, so the exact match happens here
const validateSerial = (serialNumber: string) => {
  const trimmed = serialNumber.trim();
  if (trimmed.length < SENTINEL_ONE_MIN_SERIAL_LENGTH) {
    throw new RuleViolationError({ message: "A device serial number is required to look it up in SentinelOne" });
  }
  if (trimmed.includes(",")) {
    throw new RuleViolationError({
      message: "The device serial number contains a comma, which SentinelOne filters don't support"
    });
  }
  return trimmed;
};

const fetchAgents = async (config: TSentinelOneRequestConfig, serialNumber: string) => {
  const agents: TRawSentinelOneAgent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < SENTINEL_ONE_MAX_PAGES; page += 1) {
    let data: TSentinelOneListResponse<TRawSentinelOneAgent> | undefined;
    try {
      // eslint-disable-next-line no-await-in-loop
      data = await sentinelOneRequest<TSentinelOneListResponse<TRawSentinelOneAgent>>(config, {
        serialNumber__contains: serialNumber,
        isDecommissioned: false,
        isUninstalled: false,
        limit: SENTINEL_ONE_PAGE_SIZE,
        skipCount: true,
        cursor
      });
    } catch (error) {
      throw new RuleViolationError({ message: getSentinelOneErrorMessage(error) });
    }
    if (Array.isArray(data?.data)) agents.push(...data.data);
    cursor = data?.pagination?.nextCursor ?? undefined;
    if (!cursor) return agents;
  }
  logger.warn(`SentinelOne agent lookup stopped after ${SENTINEL_ONE_MAX_PAGES} pages`);
  return agents;
};

const toTime = (value?: string | null) => {
  const time = value ? new Date(value).getTime() : Number.NaN;
  return Number.isNaN(time) ? 0 : time;
};

// A reinstalled agent leaves an older record with the same serial, so the most recently active one wins
const pickAgent = (agents: TRawSentinelOneAgent[], serialNumber: string) =>
  agents
    .filter(
      (agent) =>
        normalizeSerial(String(agent.serialNumber ?? "")) === normalizeSerial(serialNumber) &&
        agent.isDecommissioned !== true &&
        agent.isUninstalled !== true
    )
    .sort((a, b) => toTime(b.lastActiveDate) - toTime(a.lastActiveDate))[0] ?? null;

const toSentinelOneAgent = (raw: TRawSentinelOneAgent): TSentinelOneAgent => ({
  id: String(raw.id ?? ""),
  serialNumber: String(raw.serialNumber ?? ""),
  computerName: raw.computerName ?? null,
  modelName: raw.modelName ?? null,
  osType: raw.osType ?? null,
  osName: raw.osName ?? null,
  osRevision: raw.osRevision ?? null,
  isActive: raw.isActive ?? null,
  infected: raw.infected ?? null,
  activeThreats: typeof raw.activeThreats === "number" ? raw.activeThreats : null,
  operationalState: raw.operationalState ?? null,
  encryptedApplications: raw.encryptedApplications ?? null,
  lastActiveDate: raw.lastActiveDate ?? null
});

export const getSentinelOneAgentBySerial = async (
  connection: TSentinelOneConnection,
  serialNumber: string
): Promise<TSentinelOneAgent | null> => {
  const serial = validateSerial(serialNumber);
  const agent = pickAgent(await fetchAgents(connection, serial), serial);
  return agent ? toSentinelOneAgent(agent) : null;
};

export const validateSentinelOneConnectionCredentials = async (config: TSentinelOneConnectionConfig) => {
  try {
    await sentinelOneRequest(config, { limit: 1, skipCount: true });
  } catch (error) {
    throw new RuleViolationError({ message: `Unable to validate connection: ${getSentinelOneErrorMessage(error)}` });
  }
  return config.credentials;
};
