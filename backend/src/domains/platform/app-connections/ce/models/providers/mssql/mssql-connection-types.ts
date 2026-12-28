import z from "zod";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { MsSqlConnectionSchema, ValidateMsSqlConnectionCredentialsSchema } from "./mssql-connection-schemas";

export type TMsSqlConnection = z.infer<typeof MsSqlConnectionSchema>;

export type TMsSqlConnectionInput = z.infer<typeof ValidateMsSqlConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.MsSql;
  };

export type TValidateMsSqlConnectionCredentialsSchema = typeof ValidateMsSqlConnectionCredentialsSchema;
