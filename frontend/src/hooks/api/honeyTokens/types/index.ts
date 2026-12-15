import { HoneyTokenManagedBy, HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";

import {
  TAwsHoneyToken,
  TAwsHoneyTokenCredentialsResponse,
  TAwsHoneyTokenOption,
  TDashboardAwsHoneyToken
} from "./aws-honey-token";
import {
  TDashboardOpenAIHoneyToken,
  TOpenAIHoneyToken,
  TOpenAIHoneyTokenCredentialsResponse,
  TOpenAIHoneyTokenOption
} from "./openai-honey-token";

export type THoneyToken = TAwsHoneyToken | TOpenAIHoneyToken;

export type TDashboardHoneyToken = TDashboardAwsHoneyToken | TDashboardOpenAIHoneyToken;

export type THoneyTokenOption = TAwsHoneyTokenOption | TOpenAIHoneyTokenOption;

export type THoneyTokenCredentialsResponse =
  | TAwsHoneyTokenCredentialsResponse
  | TOpenAIHoneyTokenCredentialsResponse;

export type THoneyTokenOptionMap = {
  [HoneyTokenType.AWS]: TAwsHoneyTokenOption;
  [HoneyTokenType.OpenAI]: TOpenAIHoneyTokenOption;
};

export type THoneyTokenCredentialsResponseMap = {
  [HoneyTokenType.AWS]: TAwsHoneyTokenCredentialsResponse;
  [HoneyTokenType.OpenAI]: TOpenAIHoneyTokenCredentialsResponse;
};

export type TCreateHoneyTokenDTO = {
  projectId: string;
  type: HoneyTokenType;
  config: { managedBy: HoneyTokenManagedBy; connectionId?: string; openaiProjectId?: string };
  name: string;
  description?: string | null;
  secretsMapping: Record<string, string>;
  environment: string;
  secretPath: string;
};

export type TCreateHoneyTokenResponse = {
  honeyToken: THoneyToken;
  stackDeployment?: {
    deployed: boolean;
    status: string | null;
  };
};

export type TCreateOpenAIHoneyTokenProjectDTO = {
  projectId: string;
  environment: string;
  secretPath: string;
  connectionId: string;
  name: string;
};

export type TOpenAIHoneyTokenProject = { id: string; name: string };

export type TCreateOpenAIHoneyTokenProjectResponse = {
  project: TOpenAIHoneyTokenProject;
};

export type TUpdateHoneyTokenDTO = {
  honeyTokenId: string;
  projectId: string;
  name?: string;
  description?: string | null;
  secretsMapping?: Record<string, string>;
};

export type TDeleteHoneyTokenDTO = {
  honeyTokenId: string;
  projectId: string;
};

export type TRevokeHoneyTokenDTO = {
  honeyTokenId: string;
  projectId: string;
};

export {
  type TAwsHoneyToken,
  type TAwsHoneyTokenCredentialsResponse,
  type TAwsHoneyTokenOption,
  type TDashboardAwsHoneyToken
} from "./aws-honey-token";
export {
  type TDashboardHoneyTokenBase,
  type THoneyTokenBase,
  type THoneyTokenCredentialsResponseBase,
  type THoneyTokenDetails,
  type THoneyTokenEvent,
  type THoneyTokenOptionBase
} from "./honey-token-base";
export {
  type TDashboardOpenAIHoneyToken,
  type TOpenAIHoneyToken,
  type TOpenAIHoneyTokenCredentialsResponse,
  type TOpenAIHoneyTokenOption
} from "./openai-honey-token";
