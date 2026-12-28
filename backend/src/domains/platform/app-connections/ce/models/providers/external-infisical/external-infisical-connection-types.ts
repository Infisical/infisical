import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  ExternalInfisicalConnectionSchema,
  ValidateExternalInfisicalConnectionCredentialsSchema
} from "./external-infisical-connection-schemas";

export type TExternalInfisicalConnection = z.infer<typeof ExternalInfisicalConnectionSchema>;

export type TExternalInfisicalConnectionInput = z.infer<typeof ValidateExternalInfisicalConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.ExternalInfisical;
  };

export type TValidateExternalInfisicalConnectionCredentialsSchema =
  typeof ValidateExternalInfisicalConnectionCredentialsSchema;

export type TExternalInfisicalConnectionConfig = DiscriminativePick<
  TExternalInfisicalConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};
