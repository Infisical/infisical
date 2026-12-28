import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  AzureADCSConnectionSchema,
  ValidateAzureADCSConnectionCredentialsSchema
} from "./azure-adcs-connection-schemas";

export type TAzureADCSConnection = z.infer<typeof AzureADCSConnectionSchema>;

export type TAzureADCSConnectionInput = z.infer<typeof ValidateAzureADCSConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.AzureADCS;
  };

export type TValidateAzureADCSConnectionCredentialsSchema = typeof ValidateAzureADCSConnectionCredentialsSchema;

export type TAzureADCSConnectionConfig = DiscriminativePick<
  TAzureADCSConnectionInput,
  "method" | "app" | "credentials"
>;
