import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { FlyioConnectionSchema, ValidateFlyioConnectionCredentialsSchema } from "./flyio-connection-schemas";

export type TFlyioConnection = z.infer<typeof FlyioConnectionSchema>;

export type TFlyioConnectionInput = z.infer<typeof ValidateFlyioConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Flyio;
  };

export type TValidateFlyioConnectionCredentialsSchema = typeof ValidateFlyioConnectionCredentialsSchema;

export type TFlyioConnectionConfig = DiscriminativePick<TFlyioConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TFlyioApp = {
  id: string;
  name: string;
};
