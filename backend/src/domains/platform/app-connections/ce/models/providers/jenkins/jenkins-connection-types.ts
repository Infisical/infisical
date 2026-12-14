import z from "zod";

import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateJenkinsConnectionSchema,
  JenkinsConnectionSchema,
  ValidateJenkinsConnectionCredentialsSchema
} from "./jenkins-connection-schemas";

export type TJenkinsConnection = z.infer<typeof JenkinsConnectionSchema>;

export type TJenkinsConnectionInput = z.infer<typeof CreateJenkinsConnectionSchema> & {
  app: AppConnectionProvider.Jenkins;
};

export type TValidateJenkinsConnectionCredentialsSchema = typeof ValidateJenkinsConnectionCredentialsSchema;

export type TJenkinsConnectionConfig = DiscriminativePick<
  TJenkinsConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
>;

export type TJenkinsRequestConfig = Pick<TJenkinsConnectionConfig, "credentials" | "gatewayId" | "gatewayPoolId">;

export type TJenkinsGatewayDeps = {
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

export type TJenkinsFolder = {
  fullName: string;
};
