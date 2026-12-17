import { z } from "zod";

import { TMsSqlConnection } from "@app/domains/platform/app-connections/ce/module";

import {
  CreateMsSqlCredentialsRotationSchema,
  MsSqlCredentialsRotationListItemSchema,
  MsSqlCredentialsRotationSchema
} from "./mssql-credentials-rotation-schemas";

export type TMsSqlCredentialsRotation = z.infer<typeof MsSqlCredentialsRotationSchema>;

export type TMsSqlCredentialsRotationInput = z.infer<typeof CreateMsSqlCredentialsRotationSchema>;

export type TMsSqlCredentialsRotationListItem = z.infer<typeof MsSqlCredentialsRotationListItemSchema>;

export type TMsSqlCredentialsRotationWithConnection = TMsSqlCredentialsRotation & {
  connection: TMsSqlConnection;
};
