import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  OpenRouterConnectionSchema,
  ValidateOpenRouterConnectionCredentialsSchema
} from "./open-router-connection-schemas";

export type TOpenRouterConnection = z.infer<typeof OpenRouterConnectionSchema>;

export type TOpenRouterConnectionInput = z.infer<typeof ValidateOpenRouterConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.OpenRouter;
  };

export type TValidateOpenRouterConnectionCredentialsSchema = typeof ValidateOpenRouterConnectionCredentialsSchema;

export type TOpenRouterConnectionConfig = DiscriminativePick<
  TOpenRouterConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TOpenRouterWorkspace = {
  id: string;
  name: string;
  slug: string;
};

export type TOpenRouterListWorkspacesResponse = {
  data: TOpenRouterWorkspace[];
  total_count: number;
};
