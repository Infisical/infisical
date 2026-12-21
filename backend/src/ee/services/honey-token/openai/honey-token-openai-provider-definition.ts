import { z } from "zod";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { registerOpenAIHoneyTokenRouter } from "@app/ee/routes/v1/honey-token-routers/openai-honey-token-router";

import { HoneyTokenType } from "../honey-token-enums";
import type { THoneyTokenProviderDefinition } from "../honey-token-service-types";
import { honeyTokenOpenAIProviderHooksFactory } from "./honey-token-openai-service";
import { OpenAIHoneyTokenCredentialsSchema, OpenAIHoneyTokenRowConfigSchema } from "./honey-token-openai-types";

export const OPENAI_HONEY_TOKEN_PROVIDER_DEFINITION: THoneyTokenProviderDefinition<HoneyTokenType.OpenAI> = {
  type: HoneyTokenType.OpenAI,
  name: "OpenAI",
  connectionApp: AppConnectionProvider.OpenAI,
  supportsReset: false,
  mappableCredentialFields: ["apiKey"],
  describeTrigger: ({ honeyTokenName }) => ({
    message: `Honey token **${honeyTokenName}** was used for the first time.`,
    details: [],
    auditFields: {}
  }),
  rowConfigSchema: OpenAIHoneyTokenRowConfigSchema,
  credentialsResponseSchema: z.object({
    type: z.literal(HoneyTokenType.OpenAI),
    credentials: OpenAIHoneyTokenCredentialsSchema
  }),
  serviceHooksFactory: (deps) => honeyTokenOpenAIProviderHooksFactory(deps),
  registerRouter: registerOpenAIHoneyTokenRouter
};
