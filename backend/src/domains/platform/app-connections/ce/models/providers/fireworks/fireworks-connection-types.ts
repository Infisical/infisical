import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateFireworksConnectionSchema,
  FireworksConnectionSchema,
  ValidateFireworksConnectionCredentialsSchema
} from "./fireworks-connection-schemas";

export type TFireworksConnection = z.infer<typeof FireworksConnectionSchema>;

export type TFireworksConnectionInput = z.infer<typeof CreateFireworksConnectionSchema> & {
  app: AppConnectionProvider.Fireworks;
};

export type TValidateFireworksConnectionCredentialsSchema = typeof ValidateFireworksConnectionCredentialsSchema;

export type TFireworksConnectionConfig = DiscriminativePick<
  TFireworksConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};
