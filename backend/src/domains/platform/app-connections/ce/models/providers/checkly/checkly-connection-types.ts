import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { ChecklyConnectionSchema, ValidateChecklyConnectionCredentialsSchema } from "./checkly-connection-schemas";

export type TChecklyConnection = z.infer<typeof ChecklyConnectionSchema>;

export type TChecklyConnectionInput = z.infer<typeof ValidateChecklyConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Checkly;
  };

export type TValidateChecklyConnectionCredentialsSchema = typeof ValidateChecklyConnectionCredentialsSchema;

export type TChecklyConnectionConfig = DiscriminativePick<TChecklyConnection, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TChecklyVariable = {
  key: string;
  value: string;
  locked: boolean;
  secret: boolean;
};

export type TChecklyAccount = {
  id: string;
  name: string;
  runtimeId: string;
};

export type TChecklyGroupEnvironmentVariable = {
  key: string;
  value: string;
  locked: boolean;
};

export type TChecklyGroup = {
  id: string;
  name: string;
  environmentVariables?: TChecklyGroupEnvironmentVariable[];
};
