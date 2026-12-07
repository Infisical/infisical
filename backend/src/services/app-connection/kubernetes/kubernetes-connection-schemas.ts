import { z } from "zod";

import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "@app/services/app-connection/app-connection-schemas";

import { APP_CONNECTION_NAME_MAP } from "../app-connection-maps";
import { KubernetesConnectionMethod } from "./kubernetes-connection-enums";

const CLUSTER_URL_EXAMPLE = "https://k8s.example.com:6443";

const KubernetesClusterUrlSchema = z
  .string()
  .trim()
  .min(1, "Cluster URL required")
  .max(2048)
  .superRefine((value, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Cluster URL must be a valid URL, for example ${CLUSTER_URL_EXAMPLE}`
      });
      return;
    }
    if (parsed.protocol !== "https:") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Cluster URL must start with https://" });
      return;
    }
    if (parsed.username || parsed.password) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Cluster URL cannot contain a username or password" });
      return;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Cluster URL cannot contain a path or query. Enter only the API server address, for example ${CLUSTER_URL_EXAMPLE}`
      });
    }
  });

const PEM_BEGIN = "-----BEGIN ";

// The CA certificate is returned on reads, so a pasted bundle that also holds a private key must not be stored.
export const holdsOnlyCertificateBlocks = (pem: string) =>
  pem
    .split(PEM_BEGIN)
    .slice(1)
    .every((block) => block.startsWith("CERTIFICATE-----"));

export const KubernetesGatewayServiceAccountCredentialsSchema = z.object({});

export const KubernetesServiceAccountTokenCredentialsSchema = z.object({
  url: KubernetesClusterUrlSchema.describe(
    `The URL of the cluster's Kubernetes API server, for example ${CLUSTER_URL_EXAMPLE}.`
  ),
  token: z
    .string()
    .trim()
    .min(1, "Service account token required")
    .max(8192)
    .describe("The token of the service account Infisical authenticates as."),
  sslRejectUnauthorized: z.boolean().default(true).describe("Verify the API server's TLS certificate."),
  sslCertificate: z
    .string()
    .trim()
    .max(16384)
    .refine((value) => value.includes("-----BEGIN CERTIFICATE-----"), "CA certificate must be in PEM format")
    .refine(
      holdsOnlyCertificateBlocks,
      "CA certificate can only contain certificates. Remove the private key or any other block from it."
    )
    .optional()
    .describe("The cluster's CA certificate (PEM), used to verify an API server certificate from a private CA.")
});

const BaseKubernetesConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnection.Kubernetes)
});

export const KubernetesConnectionSchema = z.discriminatedUnion("method", [
  BaseKubernetesConnectionSchema.extend({
    method: z.literal(KubernetesConnectionMethod.GatewayServiceAccount),
    credentials: KubernetesGatewayServiceAccountCredentialsSchema
  }),
  BaseKubernetesConnectionSchema.extend({
    method: z.literal(KubernetesConnectionMethod.ServiceAccountToken),
    credentials: KubernetesServiceAccountTokenCredentialsSchema
  })
]);

export const SanitizedKubernetesConnectionSchema = z.discriminatedUnion("method", [
  BaseKubernetesConnectionSchema.extend({
    method: z.literal(KubernetesConnectionMethod.GatewayServiceAccount),
    credentials: KubernetesGatewayServiceAccountCredentialsSchema
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnection.Kubernetes]} (Gateway Service Account)` })
  ),
  BaseKubernetesConnectionSchema.extend({
    method: z.literal(KubernetesConnectionMethod.ServiceAccountToken),
    credentials: KubernetesServiceAccountTokenCredentialsSchema.pick({
      url: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnection.Kubernetes]} (Service Account Token)` }))
]);

export const ValidateKubernetesConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(KubernetesConnectionMethod.GatewayServiceAccount)
      .describe(
        "Authenticate as the service account of a gateway that runs inside the cluster. Requires gatewayId or gatewayPoolId."
      ),
    credentials: KubernetesGatewayServiceAccountCredentialsSchema.describe(
      "This method stores no credentials. Send an empty object."
    )
  }),
  z.object({
    method: z
      .literal(KubernetesConnectionMethod.ServiceAccountToken)
      .describe(
        "Authenticate with the cluster URL and a service account token, through a gateway that can reach the API server. Requires gatewayId or gatewayPoolId."
      ),
    credentials: KubernetesServiceAccountTokenCredentialsSchema.describe(
      "The cluster URL, service account token and TLS settings."
    )
  })
]);

export const GATEWAY_SERVICE_ACCOUNT_REQUIRES_GATEWAY_MESSAGE =
  "The Gateway Service Account method authenticates as a gateway that runs inside the cluster. Set gatewayId or gatewayPoolId.";

export const SERVICE_ACCOUNT_TOKEN_REQUIRES_GATEWAY_MESSAGE =
  "A Kubernetes connection reaches its cluster through a gateway. Set gatewayId or gatewayPoolId to a gateway that can reach the cluster's API server.";

export const CreateKubernetesConnectionSchema = ValidateKubernetesConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnection.Kubernetes, { supportsGateways: true })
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
        "New credentials for a Service Account Token connection. A Gateway Service Account connection stores none."
      )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnection.Kubernetes, { supportsGateways: true }));

export const KubernetesConnectionListItemSchema = z
  .object({
    name: z.literal("Kubernetes"),
    app: z.literal(AppConnection.Kubernetes),
    methods: z.nativeEnum(KubernetesConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnection.Kubernetes] }));
