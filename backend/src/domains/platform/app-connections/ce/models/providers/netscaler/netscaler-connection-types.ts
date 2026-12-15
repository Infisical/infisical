import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  NetScalerConnectionSchema,
  ValidateNetScalerConnectionCredentialsSchema
} from "./netscaler-connection-schemas";

export type TNetScalerConnection = z.infer<typeof NetScalerConnectionSchema>;

export type TNetScalerConnectionInput = z.infer<typeof ValidateNetScalerConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.NetScaler;
  };

export type TValidateNetScalerConnectionCredentialsSchema = typeof ValidateNetScalerConnectionCredentialsSchema;

export type TNetScalerConnectionConfig = DiscriminativePick<
  TNetScalerConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
