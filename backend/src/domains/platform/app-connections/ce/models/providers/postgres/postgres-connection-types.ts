import z from "zod";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreatePostgresConnectionSchema,
  PostgresConnectionSchema,
  ValidatePostgresConnectionCredentialsSchema
} from "./postgres-connection-schemas";

export type TPostgresConnection = z.infer<typeof PostgresConnectionSchema>;

export type TPostgresConnectionInput = z.infer<typeof CreatePostgresConnectionSchema> & {
  app: AppConnectionProvider.Postgres;
};

export type TValidatePostgresConnectionCredentialsSchema = typeof ValidatePostgresConnectionCredentialsSchema;
