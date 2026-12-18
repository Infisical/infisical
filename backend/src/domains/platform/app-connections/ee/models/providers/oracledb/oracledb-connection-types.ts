import z from "zod";

import { TAppConnectionCreateFields } from "../../../../ce/models/app-connection-create-fields";
import { AppConnectionProvider } from "../../../../ce/models/app-connection-enums";
import { OracleDBConnectionSchema, ValidateOracleDBConnectionCredentialsSchema } from "./oracledb-connection-schemas";

export type TOracleDBConnection = z.infer<typeof OracleDBConnectionSchema>;

export type TOracleDBConnectionInput = z.infer<typeof ValidateOracleDBConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.OracleDB;
  };

export type TValidateOracleDBConnectionCredentialsSchema = typeof ValidateOracleDBConnectionCredentialsSchema;
