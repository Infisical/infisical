import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateNetScalerConnectionSchema,
  NetScalerConnectionSchema,
  ValidateNetScalerConnectionCredentialsSchema
} from "./netscaler-connection-schemas";

export type TNetScalerConnection = z.infer<typeof NetScalerConnectionSchema>;

export type TNetScalerConnectionInput = z.infer<typeof CreateNetScalerConnectionSchema> & {
  app: AppConnectionProvider.NetScaler;
};

export type TValidateNetScalerConnectionCredentialsSchema = typeof ValidateNetScalerConnectionCredentialsSchema;

export type TNetScalerConnectionConfig = DiscriminativePick<
  TNetScalerConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
