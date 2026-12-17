import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SentinelOneConnectionMethod } from "../../models/providers/sentinelone/sentinelone-connection-enums";
import {
  TSentinelOneAgent,
  TSentinelOneConnectionConfig
} from "../../models/providers/sentinelone/sentinelone-connection-types";
import { SENTINEL_ONE_REQUEST_TIMEOUT_MS, sentinelOneErrorMessage } from "./errors";

const SENTINEL_ONE_AGENTS_PATH = "/web/api/v2.1/agents";
const SENTINEL_ONE_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const SENTINEL_ONE_PAGE_SIZE = 50;
const SENTINEL_ONE_MAX_PAGES = 5;
const SENTINEL_ONE_MIN_SERIAL_LENGTH = 2;

type TSentinelOneListResponse<T> = { data?: T[]; pagination?: { nextCursor?: string | null } };

type TRawSentinelOneAgent = Partial<TSentinelOneAgent> & {
  isDecommissioned?: boolean | null;
  isUninstalled?: boolean | null;
};

export const sentinelOneConnectionOption = () => ({
  name: "SentinelOne" as const,
  app: AppConnectionProvider.SentinelOne as const,
  methods: Object.values(SentinelOneConnectionMethod) as [SentinelOneConnectionMethod.ApiToken]
});

export class SentinelOneClient {
  constructor(private readonly connection: Pick<TSentinelOneConnectionConfig, "credentials">) {}

  private static normalizeSerial(serial: string) {
    return serial.trim().toUpperCase();
  }

  // The API only filters serials by substring and splits on commas, so the exact match happens here
  private static validateSerial(serialNumber: string) {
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
  }

  private static toTime(value?: string | null) {
    const time = value ? new Date(value).getTime() : Number.NaN;
    return Number.isNaN(time) ? 0 : time;
  }

  // A reinstalled agent leaves an older record with the same serial, so the most recently active one wins
  private static pickAgent(agents: TRawSentinelOneAgent[], serialNumber: string) {
    return (
      agents
        .filter(
          (agent) =>
            SentinelOneClient.normalizeSerial(String(agent.serialNumber ?? "")) ===
              SentinelOneClient.normalizeSerial(serialNumber) &&
            agent.isDecommissioned !== true &&
            agent.isUninstalled !== true
        )
        .sort((a, b) => SentinelOneClient.toTime(b.lastActiveDate) - SentinelOneClient.toTime(a.lastActiveDate))[0] ??
      null
    );
  }

  private static toSentinelOneAgent(raw: TRawSentinelOneAgent): TSentinelOneAgent {
    return {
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
    };
  }

  async getAgentBySerial(serialNumber: string): Promise<TSentinelOneAgent | null> {
    const serial = SentinelOneClient.validateSerial(serialNumber);
    const agent = SentinelOneClient.pickAgent(await this.fetchAgents(serial), serial);
    return agent ? SentinelOneClient.toSentinelOneAgent(agent) : null;
  }

  async validateCredentials() {
    try {
      await this.request({ limit: 1, skipCount: true });
    } catch (error) {
      throw new RuleViolationError({ message: `Unable to validate connection: ${sentinelOneErrorMessage(error)}` });
    }
    return this.connection.credentials;
  }

  private async request<T>(params: Record<string, string | number | boolean | undefined>) {
    const { data } = await safeRequest.get<T>(
      `${removeTrailingSlash(this.connection.credentials.instanceUrl)}${SENTINEL_ONE_AGENTS_PATH}`,
      {
        params,
        headers: { Authorization: `ApiToken ${this.connection.credentials.apiToken}`, Accept: "application/json" },
        timeout: SENTINEL_ONE_REQUEST_TIMEOUT_MS,
        maxContentLength: SENTINEL_ONE_MAX_RESPONSE_BYTES
      }
    );
    return data;
  }

  private async fetchAgents(serialNumber: string) {
    const agents: TRawSentinelOneAgent[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < SENTINEL_ONE_MAX_PAGES; page += 1) {
      let data: TSentinelOneListResponse<TRawSentinelOneAgent> | undefined;
      try {
        // eslint-disable-next-line no-await-in-loop
        data = await this.request<TSentinelOneListResponse<TRawSentinelOneAgent>>({
          serialNumber__contains: serialNumber,
          isDecommissioned: false,
          isUninstalled: false,
          limit: SENTINEL_ONE_PAGE_SIZE,
          skipCount: true,
          cursor
        });
      } catch (error) {
        throw new RuleViolationError({ message: sentinelOneErrorMessage(error) });
      }
      if (Array.isArray(data?.data)) agents.push(...data.data);
      cursor = data?.pagination?.nextCursor ?? undefined;
      if (!cursor) return agents;
    }
    logger.warn(`SentinelOne agent lookup stopped after ${SENTINEL_ONE_MAX_PAGES} pages`);
    return agents;
  }
}
