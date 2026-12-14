import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateDaytonaConnectionSchema,
  DaytonaConnectionSchema,
  ValidateDaytonaConnectionCredentialsSchema
} from "./daytona-connection-schemas";

export type TDaytonaConnection = z.infer<typeof DaytonaConnectionSchema>;

export type TDaytonaConnectionInput = z.infer<typeof CreateDaytonaConnectionSchema> & {
  app: AppConnectionProvider.Daytona;
};

export type TValidateDaytonaConnectionCredentialsSchema = typeof ValidateDaytonaConnectionCredentialsSchema;

export type TDaytonaConnectionConfig = DiscriminativePick<TDaytonaConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
