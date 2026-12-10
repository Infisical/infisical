import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnection } from "../app-connection-enums";
import {
  CreateFlooConnectionSchema,
  FlooConnectionSchema,
  ValidateFlooConnectionCredentialsSchema
} from "./floo-connection-schemas";

export type TFlooConnection = z.infer<typeof FlooConnectionSchema>;

export type TFlooConnectionInput = z.infer<typeof CreateFlooConnectionSchema> & {
  app: AppConnection.Floo;
};

export type TValidateFlooConnectionCredentialsSchema = typeof ValidateFlooConnectionCredentialsSchema;

export type TFlooConnectionConfig = DiscriminativePick<TFlooConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TFlooApp = {
  id: string;
  name: string;
};
