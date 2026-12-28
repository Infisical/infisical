import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";

import {
  TDashboardHoneyTokenBase,
  THoneyTokenBase,
  THoneyTokenCredentialsResponseBase,
  THoneyTokenOptionBase
} from "./honey-token-base";

export type TOpenAIHoneyToken = THoneyTokenBase & {
  type: HoneyTokenType.OpenAI;
  secretsMapping: {
    apiKey: string;
  };
};

export type TOpenAIHoneyTokenCredentials = {
  apiKey: string;
};

export type TOpenAIHoneyTokenCredentialsResponse = THoneyTokenCredentialsResponseBase<
  HoneyTokenType.OpenAI,
  TOpenAIHoneyTokenCredentials
>;

export type TOpenAIHoneyTokenOption = THoneyTokenOptionBase<
  HoneyTokenType.OpenAI,
  AppConnection.OpenAI
>;

export type TDashboardOpenAIHoneyToken = TOpenAIHoneyToken &
  Omit<TDashboardHoneyTokenBase, keyof THoneyTokenBase>;
