import { z } from "zod";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { KubernetesConnectionMethod } from "../../models/providers/kubernetes/kubernetes-connection-enums";
import {
  KubernetesGatewayServiceAccountCredentialsSchema,
  KubernetesServiceAccountTokenCredentialsSchema,
  ValidateKubernetesConnectionCredentialsSchema,
  GATEWAY_SERVICE_ACCOUNT_REQUIRES_GATEWAY_MESSAGE,
  SERVICE_ACCOUNT_TOKEN_REQUIRES_GATEWAY_MESSAGE
} from "../../models/providers/kubernetes/kubernetes-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseKubernetesConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Kubernetes)
});

export const SanitizedKubernetesConnectionSchema = z.discriminatedUnion("method", [
  BaseKubernetesConnectionSchema.extend({
    method: z.literal(KubernetesConnectionMethod.GatewayServiceAccount),
    credentials: KubernetesGatewayServiceAccountCredentialsSchema
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Kubernetes]} (Gateway Service Account)` })
  ),
  BaseKubernetesConnectionSchema.extend({
    method: z.literal(KubernetesConnectionMethod.ServiceAccountToken),
    credentials: KubernetesServiceAccountTokenCredentialsSchema.pick({
      url: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Kubernetes]} (Service Account Token)` })
  )
]);

export const CreateKubernetesConnectionSchema = ValidateKubernetesConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Kubernetes, { supportsGateways: true })
).superRefine((data, ctx) => {
  if (!data.gatewayId && !data.gatewayPoolId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        data.method === KubernetesConnectionMethod.GatewayServiceAccount
          ? GATEWAY_SERVICE_ACCOUNT_REQUIRES_GATEWAY_MESSAGE
          : SERVICE_ACCOUNT_TOKEN_REQUIRES_GATEWAY_MESSAGE,
      path: ["gatewayId"]
    });
  }
});

export const UpdateKubernetesConnectionSchema = z
  .object({
    credentials: z
      .union([
        KubernetesServiceAccountTokenCredentialsSchema,
        KubernetesGatewayServiceAccountCredentialsSchema.strict()
      ])
      .optional()
      .describe(
        "New credentials for a Service Account Token connection, required when the update changes its gateway or gateway pool. A Gateway Service Account connection stores none."
      )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Kubernetes, { supportsGateways: true }));

export const KubernetesConnectionListItemSchema = z
  .object({
    name: z.literal("Kubernetes"),
    app: z.literal(AppConnectionProvider.Kubernetes),
    methods: z.nativeEnum(KubernetesConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Kubernetes] }));
