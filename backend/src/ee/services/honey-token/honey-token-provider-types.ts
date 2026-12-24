import { OrderByDirection } from "@app/lib/types";

import { TAwsHoneyTokenCreateConfig, TAwsHoneyTokenCredentials } from "./aws/honey-token-aws-types";
import { HoneyTokenType } from "./honey-token-enums";
import { TAwsHoneyTokenConfig } from "./honey-token-types";
import { TOpenAIHoneyTokenCreateConfig, TOpenAIHoneyTokenCredentials } from "./openai/honey-token-openai-types";

export type THoneyTokenCreateConfigByType = {
  [HoneyTokenType.AWS]: TAwsHoneyTokenCreateConfig;
  [HoneyTokenType.OpenAI]: TOpenAIHoneyTokenCreateConfig;
};

export type THoneyTokenCreateInput = {
  [T in HoneyTokenType]: { type: T; config: THoneyTokenCreateConfigByType[T] };
}[HoneyTokenType] & {
  projectId: string;
  name: string;
  description?: string | null;
  secretsMapping: Record<string, string>;
  environment: string;
  secretPath: string;
};

export type THoneyTokenUpdateInput = {
  honeyTokenId: string;
  name?: string;
  description?: string | null;
  secretsMapping?: Record<string, string>;
};

export type THoneyTokenByIdInput = { honeyTokenId: string };

export type THoneyTokenListInput = {
  projectId: string;
  environments: string[];
  secretPath: string;
  search?: string;
  orderBy?: string;
  orderDirection?: OrderByDirection;
  limit?: number;
  offset?: number;
};

// Organization-level settings. OpenAI has none: each token names its connection and project.
export type THoneyTokenConfigByType = {
  [HoneyTokenType.AWS]: TAwsHoneyTokenConfig;
};

export type THoneyTokenConfigType = keyof THoneyTokenConfigByType;

// The provider's own fields on a trigger's audit log event, besides the ones every honey token has.
export type THoneyTokenTriggerAuditFieldsByType = {
  [HoneyTokenType.AWS]: { sourceIp: string; awsRegion: string };
  [HoneyTokenType.OpenAI]: Record<string, never>;
};

export type THoneyTokenDisplayCredentialsByType = {
  [HoneyTokenType.AWS]: TAwsHoneyTokenCredentials;
  [HoneyTokenType.OpenAI]: TOpenAIHoneyTokenCredentials;
};

export type THoneyTokenTestConnectionResponseByType = {
  [HoneyTokenType.AWS]: {
    isConnected: boolean;
    status: string | null;
    stackName: string;
  };
};
