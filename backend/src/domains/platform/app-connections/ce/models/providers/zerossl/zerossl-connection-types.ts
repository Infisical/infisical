import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { ValidateZeroSslConnectionCredentialsSchema, ZeroSslConnectionSchema } from "./zerossl-connection-schemas";

export type TZeroSslConnection = z.infer<typeof ZeroSslConnectionSchema>;

export type TZeroSslConnectionInput = z.infer<typeof ValidateZeroSslConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.ZeroSSL;
  };

export type TValidateZeroSslConnectionCredentialsSchema = typeof ValidateZeroSslConnectionCredentialsSchema;

export type TZeroSslConnectionConfig = DiscriminativePick<TZeroSslConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
