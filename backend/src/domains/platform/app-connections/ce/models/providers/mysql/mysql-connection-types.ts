import z from "zod";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { MySqlConnectionSchema, ValidateMySqlConnectionCredentialsSchema } from "./mysql-connection-schemas";

export type TMySqlConnection = z.infer<typeof MySqlConnectionSchema>;

export type TMySqlConnectionInput = z.infer<typeof ValidateMySqlConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.MySql;
  };

export type TValidateMySqlConnectionCredentialsSchema = typeof ValidateMySqlConnectionCredentialsSchema;
