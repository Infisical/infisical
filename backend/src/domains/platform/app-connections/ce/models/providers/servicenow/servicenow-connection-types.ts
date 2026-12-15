import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  ServiceNowConnectionSchema,
  ValidateServiceNowConnectionCredentialsSchema
} from "./servicenow-connection-schemas";

export type TServiceNowConnection = z.infer<typeof ServiceNowConnectionSchema>;

export type TServiceNowConnectionInput = z.infer<typeof ValidateServiceNowConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.ServiceNow;
  };

export type TValidateServiceNowConnectionCredentialsSchema = typeof ValidateServiceNowConnectionCredentialsSchema;

export type TServiceNowConnectionConfig = DiscriminativePick<
  TServiceNowConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};
