import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { ImpervaConnectionSchema, ValidateImpervaConnectionCredentialsSchema } from "./imperva-connection-schemas";

export type TImpervaConnection = z.infer<typeof ImpervaConnectionSchema>;

export type TImpervaConnectionInput = z.infer<typeof ValidateImpervaConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Imperva;
  };

export type TValidateImpervaConnectionCredentialsSchema = typeof ValidateImpervaConnectionCredentialsSchema;

export type TImpervaConnectionConfig = DiscriminativePick<
  TImpervaConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
