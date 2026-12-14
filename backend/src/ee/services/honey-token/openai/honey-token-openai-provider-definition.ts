import { z } from "zod";

import { registerOpenAIHoneyTokenRouter } from "@app/ee/routes/v1/honey-token-routers/openai-honey-token-router";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { HoneyTokenType } from "../honey-token-enums";
import type { THoneyTokenProviderDefinition } from "../honey-token-service-types";
import { honeyTokenOpenAIProviderHooksFactory } from "./honey-token-openai-service";
import { OpenAIHoneyTokenCredentialsSchema } from "./honey-token-openai-types";

export const OPENAI_HONEY_TOKEN_PROVIDER_DEFINITION: THoneyTokenProviderDefinition<HoneyTokenType.OpenAI> = {
  type: HoneyTokenType.OpenAI,
  name: "OpenAI",
  connectionApp: AppConnection.OpenAI,
  capabilities: { signal: "first-use", supportsReset: false },
  mappableCredentialFields: ["apiKey"],
  describeTrigger: ({ honeyTokenName }) => `Honey token **${honeyTokenName}** was used for the first time.`,
  credentialsResponseSchema: z.object({
    type: z.literal(HoneyTokenType.OpenAI),
    credentials: OpenAIHoneyTokenCredentialsSchema
  }),
  serviceHooksFactory: (deps) => honeyTokenOpenAIProviderHooksFactory(deps),
  registerRouter: registerOpenAIHoneyTokenRouter
};
