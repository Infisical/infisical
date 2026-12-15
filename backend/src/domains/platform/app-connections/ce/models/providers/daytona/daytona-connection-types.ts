import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { DaytonaConnectionSchema, ValidateDaytonaConnectionCredentialsSchema } from "./daytona-connection-schemas";

export type TDaytonaConnection = z.infer<typeof DaytonaConnectionSchema>;

export type TDaytonaConnectionInput = z.infer<typeof ValidateDaytonaConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Daytona;
  };

export type TValidateDaytonaConnectionCredentialsSchema = typeof ValidateDaytonaConnectionCredentialsSchema;

export type TDaytonaConnectionConfig = DiscriminativePick<TDaytonaConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
