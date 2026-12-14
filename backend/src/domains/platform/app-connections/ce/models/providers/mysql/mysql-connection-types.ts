import z from "zod";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateMySqlConnectionSchema,
  MySqlConnectionSchema,
  ValidateMySqlConnectionCredentialsSchema
} from "./mysql-connection-schemas";

export type TMySqlConnection = z.infer<typeof MySqlConnectionSchema>;

export type TMySqlConnectionInput = z.infer<typeof CreateMySqlConnectionSchema> & {
  app: AppConnectionProvider.MySql;
};

export type TValidateMySqlConnectionCredentialsSchema = typeof ValidateMySqlConnectionCredentialsSchema;
