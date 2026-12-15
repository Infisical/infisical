import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  FireworksConnectionSchema,
  ValidateFireworksConnectionCredentialsSchema
} from "./fireworks-connection-schemas";

export type TFireworksConnection = z.infer<typeof FireworksConnectionSchema>;

export type TFireworksConnectionInput = z.infer<typeof ValidateFireworksConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Fireworks;
  };

export type TValidateFireworksConnectionCredentialsSchema = typeof ValidateFireworksConnectionCredentialsSchema;

export type TFireworksConnectionConfig = DiscriminativePick<
  TFireworksConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};
