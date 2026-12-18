import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { Rfc2136ConnectionSchema, ValidateRfc2136ConnectionCredentialsSchema } from "./rfc2136-connection-schemas";

export type TRfc2136Connection = z.infer<typeof Rfc2136ConnectionSchema>;

export type TRfc2136ConnectionInput = z.infer<typeof ValidateRfc2136ConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Rfc2136;
  };

export type TValidateRfc2136ConnectionCredentialsSchema = typeof ValidateRfc2136ConnectionCredentialsSchema;

export type TRfc2136ConnectionConfig = DiscriminativePick<
  TRfc2136ConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
