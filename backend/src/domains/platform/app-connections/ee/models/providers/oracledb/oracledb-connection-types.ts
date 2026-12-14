import z from "zod";

import { AppConnectionProvider } from "../../../../ce/models/app-connection-enums";
import {
  CreateOracleDBConnectionSchema,
  OracleDBConnectionSchema,
  ValidateOracleDBConnectionCredentialsSchema
} from "./oracledb-connection-schemas";

export type TOracleDBConnection = z.infer<typeof OracleDBConnectionSchema>;

export type TOracleDBConnectionInput = z.infer<typeof CreateOracleDBConnectionSchema> & {
  app: AppConnectionProvider.OracleDB;
};

export type TValidateOracleDBConnectionCredentialsSchema = typeof ValidateOracleDBConnectionCredentialsSchema;
