import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { DevinConnectionSchema, ValidateDevinConnectionCredentialsSchema } from "./devin-connection-schemas";

export type TDevinConnection = z.infer<typeof DevinConnectionSchema>;

export type TDevinConnectionInput = z.infer<typeof ValidateDevinConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Devin;
  };

export type TValidateDevinConnectionCredentialsSchema = typeof ValidateDevinConnectionCredentialsSchema;

export type TDevinConnectionConfig = DiscriminativePick<TDevinConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
