import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { LiteLLMConnectionSchema, ValidateLiteLLMConnectionCredentialsSchema } from "./litellm-connection-schemas";

export type TLiteLLMConnection = z.infer<typeof LiteLLMConnectionSchema>;

export type TLiteLLMConnectionInput = z.infer<typeof ValidateLiteLLMConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.LiteLLM;
  };

export type TValidateLiteLLMConnectionCredentialsSchema = typeof ValidateLiteLLMConnectionCredentialsSchema;

export type TLiteLLMConnectionConfig = DiscriminativePick<TLiteLLMConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
