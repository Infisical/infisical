import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { HerokuConnectionSchema, ValidateHerokuConnectionCredentialsSchema } from "./heroku-connection-schemas";

export type THerokuConnection = z.infer<typeof HerokuConnectionSchema>;

export type THerokuConnectionInput = z.infer<typeof ValidateHerokuConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Heroku;
  };

export type TValidateHerokuConnectionCredentialsSchema = typeof ValidateHerokuConnectionCredentialsSchema;

export type THerokuConnectionConfig = DiscriminativePick<THerokuConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type THerokuApp = {
  name: string;
  id: string;
};
