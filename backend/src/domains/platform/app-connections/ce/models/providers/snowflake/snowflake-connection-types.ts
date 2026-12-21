import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  SnowflakeConnectionSchema,
  ValidateSnowflakeConnectionCredentialsSchema
} from "./snowflake-connection-schemas";

export type TSnowflakeConnection = z.infer<typeof SnowflakeConnectionSchema>;

export type TSnowflakeConnectionInput = z.infer<typeof ValidateSnowflakeConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Snowflake;
  };

export type TValidateSnowflakeConnectionCredentialsSchema = typeof ValidateSnowflakeConnectionCredentialsSchema;

export type TSnowflakeConnectionConfig = DiscriminativePick<
  TSnowflakeConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};
