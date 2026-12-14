import z from "zod";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateMsSqlConnectionSchema,
  MsSqlConnectionSchema,
  ValidateMsSqlConnectionCredentialsSchema
} from "./mssql-connection-schemas";

export type TMsSqlConnection = z.infer<typeof MsSqlConnectionSchema>;

export type TMsSqlConnectionInput = z.infer<typeof CreateMsSqlConnectionSchema> & {
  app: AppConnectionProvider.MsSql;
};

export type TValidateMsSqlConnectionCredentialsSchema = typeof ValidateMsSqlConnectionCredentialsSchema;
