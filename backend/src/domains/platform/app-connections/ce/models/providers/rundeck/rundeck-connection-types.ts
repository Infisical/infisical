import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { RundeckConnectionSchema, ValidateRundeckConnectionCredentialsSchema } from "./rundeck-connection-schemas";

export type TRundeckConnection = z.infer<typeof RundeckConnectionSchema>;

export type TRundeckConnectionInput = z.infer<typeof ValidateRundeckConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Rundeck;
  };

export type TValidateRundeckConnectionCredentialsSchema = typeof ValidateRundeckConnectionCredentialsSchema;

export type TRundeckConnectionConfig = DiscriminativePick<TRundeckConnectionInput, "method" | "app" | "credentials">;

export type TRundeckProject = {
  name: string;
};
