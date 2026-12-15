import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  SpaceliftConnectionSchema,
  ValidateSpaceliftConnectionCredentialsSchema
} from "./spacelift-connection-schemas";

export type TSpaceliftConnection = z.infer<typeof SpaceliftConnectionSchema>;

export type TSpaceliftConnectionInput = z.infer<typeof ValidateSpaceliftConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Spacelift;
  };

export type TValidateSpaceliftConnectionCredentialsSchema = typeof ValidateSpaceliftConnectionCredentialsSchema;

export type TSpaceliftConnectionConfig = DiscriminativePick<
  TSpaceliftConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};
