import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { OpenAIConnectionSchema, ValidateOpenAIConnectionCredentialsSchema } from "./openai-connection-schemas";

export type TOpenAIConnection = z.infer<typeof OpenAIConnectionSchema>;

export type TOpenAIConnectionInput = z.infer<typeof ValidateOpenAIConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.OpenAI;
  };

export type TValidateOpenAIConnectionCredentialsSchema = typeof ValidateOpenAIConnectionCredentialsSchema;

export type TOpenAIConnectionConfig = DiscriminativePick<TOpenAIConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TOpenAIProject = {
  id: string;
  name: string;
  status: string;
  created_at: number;
  archived_at: number | null;
};

export type TOpenAIListProjectsResponse = {
  object: string;
  data: TOpenAIProject[];
  first_id: string;
  last_id: string;
  has_more: boolean;
};

export type TOpenAIList<T> = {
  object: "list";
  data: T[];
  first_id?: string | null;
  last_id?: string | null;
  has_more: boolean;
};

export type TOpenAIAdminProject = {
  id: string;
  name?: string | null;
  status?: string | null;
  archived_at?: number | null;
};

export type TOpenAIProjectRateLimit = {
  id: string;
  model: string;
} & Partial<Record<string, number | string>>;

export type TOpenAIProjectApiKey = {
  id: string;
  last_used_at: number | null;
  owner?: { type?: string; service_account?: { id: string; name?: string } };
};

export type TOpenAIServiceAccount = {
  id: string;
  api_key?: { id: string; value: string } | null;
};

export type TOpenAISpendLimit = { threshold_amount: number; currency: string; interval: string };
