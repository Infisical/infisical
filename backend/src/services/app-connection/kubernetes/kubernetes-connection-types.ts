import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnection } from "../app-connection-enums";
import {
  CreateKubernetesConnectionSchema,
  KubernetesConnectionSchema,
  KubernetesServiceAccountTokenCredentialsSchema,
  ValidateKubernetesConnectionCredentialsSchema
} from "./kubernetes-connection-schemas";

export type TKubernetesConnection = z.infer<typeof KubernetesConnectionSchema>;

export type TKubernetesConnectionInput = z.infer<typeof CreateKubernetesConnectionSchema> & {
  app: AppConnection.Kubernetes;
};

export type TValidateKubernetesConnectionCredentialsSchema = typeof ValidateKubernetesConnectionCredentialsSchema;

export type TKubernetesConnectionConfig = DiscriminativePick<
  TKubernetesConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
>;

export type TKubernetesServiceAccountTokenCredentials = z.infer<typeof KubernetesServiceAccountTokenCredentialsSchema>;
