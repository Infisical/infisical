import { HttpStatusCode, isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn/string";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator/safe-request";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { KeeperConnectionMethod } from "../../models/providers/keeper/keeper-connection-enums";
import {
  TKeeperCommandResponse,
  TKeeperConnectionConfig,
  TKeeperListSharedFoldersRow,
  TKeeperSharedFolder
} from "../../models/providers/keeper/keeper-connection-types";
import { KeeperCommandError, keeperErrorReason } from "./errors";

export const KEEPER_UID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Commander parses a positional UID starting with "-" as a flag and Service Mode blocks the "--" separator.
// record-add never generates such a UID, so this only skips records created by other Keeper clients.
export const isAddressableKeeperUid = (uid: string) => KEEPER_UID_PATTERN.test(uid) && !uid.startsWith("-");

export const quoteKeeperArg = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;

const redactSensitiveValues = (text: string, sensitiveValues: string[]) =>
  sensitiveValues.filter(Boolean).reduce((redacted, value) => redacted.split(value).join("[REDACTED]"), text);

export const keeperConnectionOption = () => {
  return {
    name: "Keeper" as const,
    app: AppConnectionProvider.Keeper as const,
    methods: Object.values(KeeperConnectionMethod) as [KeeperConnectionMethod.ApiKey]
  };
};

/** Runs Keeper Commander Service Mode commands with one connection's API key. */
export class KeeperClient {
  constructor(private readonly connection: Pick<TKeeperConnectionConfig, "credentials">) {}

  async executeCommand<T = unknown>(command: string, { sensitiveValues = [] }: { sensitiveValues?: string[] } = {}) {
    const { apiKey, instanceUrl } = this.connection.credentials;
    const [commandName] = command.split(" ");

    let response: TKeeperCommandResponse<T>;
    try {
      const { data } = await safeRequest.post<TKeeperCommandResponse<T>>(
        `${removeTrailingSlash(instanceUrl)}/api/v1/executecommand`,
        { command },
        {
          timeout: 30_000,
          headers: {
            "api-key": apiKey,
            Accept: "application/json",
            "Content-Type": "application/json"
          }
        }
      );
      response = data;
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }

      if (isAxiosError(error) && error.response) {
        logger.error({ error }, "Keeper Commander error");
        const { status } = error.response;
        const reason = keeperErrorReason(error.response.data as unknown);

        throw new KeeperCommandError({
          statusCode: status,
          message: reason
            ? `Keeper Commander failed to run '${commandName}' (${status} status): ${redactSensitiveValues(reason, sensitiveValues)}`
            : `Keeper Commander returned ${status} status when running '${commandName}'.`
        });
      }

      const networkErrorCode = isAxiosError(error) && error.code ? ` (${error.code})` : "";

      throw new KeeperCommandError({
        message: `Could not reach Keeper Commander${networkErrorCode}. Verify the instance URL points to a running Commander Service Mode instance.`
      });
    }

    if (response?.status !== "success") {
      const reason = keeperErrorReason(response);

      throw new KeeperCommandError({
        message: reason
          ? `Keeper Commander failed to run '${commandName}': ${redactSensitiveValues(reason, sensitiveValues)}`
          : `Keeper Commander did not accept the '${commandName}' command. Verify the API key is allowed to run it.`
      });
    }

    return response.data;
  }

  async validateCredentials() {
    try {
      await this.executeCommand("whoami");
    } catch (error: unknown) {
      if (!(error instanceof KeeperCommandError)) {
        throw error;
      }

      if (error.statusCode === HttpStatusCode.Unauthorized || error.statusCode === HttpStatusCode.Forbidden) {
        throw new RuleViolationError({
          message: "Unable to validate connection: the Keeper API key was rejected. Verify the key and try again."
        });
      }

      throw new RuleViolationError({ message: `Unable to validate connection: ${error.message}` });
    }

    return this.connection.credentials;
  }

  syncDown() {
    return this.executeCommand("sync-down");
  }

  async listSharedFolders(): Promise<TKeeperSharedFolder[]> {
    await this.syncDown();

    const rows = await this.executeCommand<TKeeperListSharedFoldersRow[]>("list-sf --format=json");

    if (!Array.isArray(rows)) return [];

    return rows
      .filter((row) => typeof row?.shared_folder_uid === "string" && isAddressableKeeperUid(row.shared_folder_uid))
      .map((row) => ({ uid: row.shared_folder_uid, name: row.name || row.shared_folder_uid }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
