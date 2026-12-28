import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { HoneyTokenManagedBy, HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import type { TCreateHoneyTokenDTO, THoneyTokenEvent } from "@app/hooks/api/honeyTokens/types";

export type THoneyTokenEventColumnDisplay =
  | "text"
  | "ipAddress"
  | "identifier"
  | "userAgent"
  | "relativeTime";

export type THoneyTokenEventColumn = {
  key: string;
  label: string;
  v3Label: string;
  display: THoneyTokenEventColumnDisplay;
  value: (event: THoneyTokenEvent) => string | undefined;
};

type THoneyTokenConfig = TCreateHoneyTokenDTO["config"];
type THoneyTokenConfigField = Exclude<keyof THoneyTokenConfig, "managedBy">;

export enum OpenAIHoneyTokenProjectMode {
  Existing = "existing",
  New = "new"
}

export const DEFAULT_OPENAI_HONEY_TOKEN_PROJECT_NAME = "Honey Tokens";
export const OPENAI_HONEY_TOKEN_PROJECT_NAME_MAX_LENGTH = 64;

export const getOpenAIHoneyTokenProjectError = ({
  openaiProjectMode,
  openaiProjectId,
  newOpenAIProjectName
}: {
  openaiProjectMode?: OpenAIHoneyTokenProjectMode;
  openaiProjectId?: string;
  newOpenAIProjectName?: string;
}): { field: "openaiProjectId" | "newOpenAIProjectName"; message: string } | undefined => {
  if (openaiProjectMode !== OpenAIHoneyTokenProjectMode.New)
    return openaiProjectId
      ? undefined
      : { field: "openaiProjectId", message: "Select an OpenAI project" };
  const name = newOpenAIProjectName?.trim() ?? "";
  if (!name) return { field: "newOpenAIProjectName", message: "Enter a project name" };
  if (name.length > OPENAI_HONEY_TOKEN_PROJECT_NAME_MAX_LENGTH)
    return {
      field: "newOpenAIProjectName",
      message: `Cannot exceed ${OPENAI_HONEY_TOKEN_PROJECT_NAME_MAX_LENGTH} characters`
    };
  return undefined;
};

export const HONEY_TOKEN_MAP: Record<
  HoneyTokenType,
  {
    name: string;
    image: string;
    size: number;
    description: string;
    // A token that reports only its first use can't be reset: after a trigger it never reports again.
    supportsReset: boolean;
    eventColumns: THoneyTokenEventColumn[];
    fixedManagedBy?: HoneyTokenManagedBy;
    configFields: THoneyTokenConfigField[];
    credentialNoun: string;
    revokedNotice: string;
    revokeDescription: string;
    revokedDescription: string;
  }
> = {
  [HoneyTokenType.AWS]: {
    name: "AWS",
    image: "Amazon Web Services.png",
    size: 50,
    description: "Decoy IAM access keys that alert on every API call made with them.",
    supportsReset: true,
    eventColumns: [
      {
        key: "region",
        label: "Region",
        v3Label: "Region",
        display: "text",
        value: (event) => event.metadata?.awsRegion
      },
      {
        key: "sourceIp",
        label: "IP address",
        v3Label: "IP Address",
        display: "ipAddress",
        value: (event) => event.metadata?.sourceIp
      },
      {
        key: "userAgent",
        label: "User agent",
        v3Label: "User Agent",
        display: "userAgent",
        value: (event) => event.metadata?.userAgent
      }
    ],
    configFields: [],
    credentialNoun: "AWS IAM credentials",
    revokedNotice: "The AWS IAM credentials have been revoked and the decoy secrets removed.",
    revokeDescription:
      "Revokes the AWS IAM credentials and removes the decoy secrets from this environment.",
    revokedDescription:
      "The AWS IAM credentials are revoked and the decoy secrets removed. The record and its events are kept for audit."
  },
  [HoneyTokenType.OpenAI]: {
    name: "OpenAI",
    image: "OpenAI.png",
    size: 50,
    description: "A decoy OpenAI API key that alerts the first time anyone uses it.",
    supportsReset: false,
    // OpenAI reports only when a key was last used, with no request details.
    eventColumns: [
      {
        key: "keyId",
        label: "Key ID",
        v3Label: "Key ID",
        display: "identifier",
        value: (event) => event.metadata?.keyId
      },
      {
        key: "detectedAt",
        label: "Detected",
        v3Label: "Detected",
        display: "relativeTime",
        value: (event) => event.metadata?.detectedAt ?? event.createdAt
      }
    ],
    fixedManagedBy: HoneyTokenManagedBy.Organization,
    configFields: ["connectionId", "openaiProjectId", "newOpenAIProjectName"],
    credentialNoun: "decoy OpenAI API key",
    revokedNotice: "The decoy OpenAI API key has been revoked and the decoy secrets removed.",
    revokeDescription:
      "Deletes the decoy OpenAI API key and removes the decoy secret from this environment.",
    revokedDescription:
      "The decoy OpenAI API key is deleted and the decoy secret removed. The record and its events are kept for audit."
  }
};

export const pickHoneyTokenConfigFields = (
  type: HoneyTokenType,
  values: Partial<THoneyTokenConfig>
): Partial<Pick<THoneyTokenConfig, THoneyTokenConfigField>> =>
  Object.fromEntries(
    HONEY_TOKEN_MAP[type].configFields
      .filter((field) => values[field] !== undefined)
      .map((field) => [field, values[field]])
  );

// The API takes exactly one of openaiProjectId and newOpenAIProjectName, so only the chosen one is sent.
export const buildHoneyTokenConfig = (
  type: HoneyTokenType,
  {
    openaiProjectMode,
    openaiProjectId,
    newOpenAIProjectName,
    ...values
  }: Partial<THoneyTokenConfig> & { openaiProjectMode?: OpenAIHoneyTokenProjectMode }
): THoneyTokenConfig => ({
  managedBy:
    HONEY_TOKEN_MAP[type].fixedManagedBy ?? values.managedBy ?? HoneyTokenManagedBy.Organization,
  ...pickHoneyTokenConfigFields(type, {
    ...values,
    ...(openaiProjectMode === OpenAIHoneyTokenProjectMode.New
      ? { newOpenAIProjectName: newOpenAIProjectName?.trim() }
      : { openaiProjectId })
  })
});

export const HONEY_TOKEN_CONNECTION_MAP: Record<HoneyTokenType, AppConnection> = {
  [HoneyTokenType.AWS]: AppConnection.AWS,
  [HoneyTokenType.OpenAI]: AppConnection.OpenAI
};

export const HONEY_TOKEN_CREDENTIAL_FIELDS: Record<
  HoneyTokenType,
  { key: string; label: string }[]
> = {
  [HoneyTokenType.AWS]: [
    { key: "accessKeyId", label: "Access Key ID" },
    { key: "secretAccessKey", label: "Secret Access Key" }
  ],
  [HoneyTokenType.OpenAI]: [{ key: "apiKey", label: "API Key" }]
};

export const HONEY_TOKEN_DEFAULT_SECRET_NAMES: Record<HoneyTokenType, Record<string, string>> = {
  [HoneyTokenType.AWS]: {
    accessKeyId: "AWS_ACCESS_KEY_ID",
    secretAccessKey: "AWS_SECRET_ACCESS_KEY"
  },
  [HoneyTokenType.OpenAI]: {
    apiKey: "OPENAI_API_KEY"
  }
};
