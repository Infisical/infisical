import z from "zod";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { PostgresConnectionSchema, ValidatePostgresConnectionCredentialsSchema } from "./postgres-connection-schemas";

export type TPostgresConnection = z.infer<typeof PostgresConnectionSchema>;

export type TPostgresConnectionInput = z.infer<typeof ValidatePostgresConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Postgres;
  };

export type TValidatePostgresConnectionCredentialsSchema = typeof ValidatePostgresConnectionCredentialsSchema;
