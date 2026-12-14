import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";

export const HONEY_TOKEN_MAP: Record<
  HoneyTokenType,
  {
    name: string;
    image: string;
    size: number;
    description: string;
    // A token that reports only its first use can't be reset: after a trigger it never reports again.
    supportsReset: boolean;
  }
> = {
  [HoneyTokenType.AWS]: {
    name: "AWS",
    image: "Amazon Web Services.png",
    size: 50,
    description: "Decoy IAM access keys that alert on every API call made with them.",
    supportsReset: true
  },
  [HoneyTokenType.OpenAI]: {
    name: "OpenAI",
    image: "OpenAI.png",
    size: 50,
    description: "A decoy OpenAI API key that alerts the first time anyone uses it.",
    supportsReset: false
  }
};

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
