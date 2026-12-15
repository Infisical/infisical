import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  S3CompatibleConnectionSchema,
  ValidateS3CompatibleConnectionCredentialsSchema
} from "./s3-compatible-connection-schemas";

export type TS3CompatibleConnection = z.infer<typeof S3CompatibleConnectionSchema>;

export type TS3CompatibleConnectionInput = z.infer<typeof ValidateS3CompatibleConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.S3Compatible;
  };

export type TValidateS3CompatibleConnectionCredentialsSchema = typeof ValidateS3CompatibleConnectionCredentialsSchema;

export type TS3CompatibleConnectionConfig = DiscriminativePick<
  TS3CompatibleConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};
