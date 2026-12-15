import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { CoolifyResourceType } from "./coolify-connection-enums";
import { CoolifyConnectionSchema, ValidateCoolifyConnectionCredentialsSchema } from "./coolify-connection-schemas";

export type TCoolifyConnection = z.infer<typeof CoolifyConnectionSchema>;

export type TCoolifyConnectionInput = z.infer<typeof ValidateCoolifyConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Coolify;
  };

export type TValidateCoolifyConnectionCredentialsSchema = typeof ValidateCoolifyConnectionCredentialsSchema;

export type TCoolifyConnectionConfig = DiscriminativePick<
  TCoolifyConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
>;

export type TCoolifyRequestConfig = Pick<TCoolifyConnectionConfig, "credentials" | "gatewayId" | "gatewayPoolId">;

export type TCoolifyResource = {
  id: string;
  name: string;
  type: CoolifyResourceType;
  projectName: string;
  environmentName: string;
};
