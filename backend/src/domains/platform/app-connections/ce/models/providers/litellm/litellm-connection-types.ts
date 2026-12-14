import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateLiteLLMConnectionSchema,
  LiteLLMConnectionSchema,
  ValidateLiteLLMConnectionCredentialsSchema
} from "./litellm-connection-schemas";

export type TLiteLLMConnection = z.infer<typeof LiteLLMConnectionSchema>;

export type TLiteLLMConnectionInput = z.infer<typeof CreateLiteLLMConnectionSchema> & {
  app: AppConnectionProvider.LiteLLM;
};

export type TValidateLiteLLMConnectionCredentialsSchema = typeof ValidateLiteLLMConnectionCredentialsSchema;

export type TLiteLLMConnectionConfig = DiscriminativePick<TLiteLLMConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
