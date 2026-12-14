import z from "zod";

import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import { CoolifyResourceType } from "./coolify-connection-enums";
import {
  CoolifyConnectionSchema,
  CreateCoolifyConnectionSchema,
  ValidateCoolifyConnectionCredentialsSchema
} from "./coolify-connection-schemas";

export type TCoolifyConnection = z.infer<typeof CoolifyConnectionSchema>;

export type TCoolifyConnectionInput = z.infer<typeof CreateCoolifyConnectionSchema> & {
  app: AppConnectionProvider.Coolify;
};

export type TValidateCoolifyConnectionCredentialsSchema = typeof ValidateCoolifyConnectionCredentialsSchema;

export type TCoolifyConnectionConfig = DiscriminativePick<
  TCoolifyConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
>;

export type TCoolifyRequestConfig = Pick<TCoolifyConnectionConfig, "credentials" | "gatewayId" | "gatewayPoolId">;

export type TCoolifyGatewayDeps = {
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

export type TCoolifyResource = {
  id: string;
  name: string;
  type: CoolifyResourceType;
  projectName: string;
  environmentName: string;
};
