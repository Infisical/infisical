import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { GcpConnectionMethod } from "../../models/providers/gcp/gcp-connection-enums";
import {
  GcpConnectionServiceAccountImpersonationCredentialsSchema,
  GcpConnectionWorkloadIdentityFederationInputCredentialsSchema,
  GcpConnectionWorkloadIdentityFederationOutputCredentialsSchema,
  GcpConnectionFederatedCredentialSchema,
  ValidateGcpConnectionCredentialsSchema
} from "../../models/providers/gcp/gcp-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseGcpConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.GCP) });

export const SanitizedGcpConnectionSchema = z.discriminatedUnion("method", [
  BaseGcpConnectionSchema.extend({
    method: z.literal(GcpConnectionMethod.ServiceAccountImpersonation),
    credentials: GcpConnectionServiceAccountImpersonationCredentialsSchema.pick({})
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GCP]} (Service Account Impersonation)` })
  ),
  BaseGcpConnectionSchema.extend({
    method: z.literal(GcpConnectionMethod.WorkloadIdentityFederation),
    credentials: GcpConnectionWorkloadIdentityFederationOutputCredentialsSchema.pick({
      workloadIdentityProvider: true,
      serviceAccountEmail: true
    }).extend({
      federatedCredential: GcpConnectionFederatedCredentialSchema.describe(
        "The values to configure on the GCP workload identity pool provider and IAM binding. The issuer is null when SITE_URL is not set."
      )
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.GCP]} (Workload Identity Federation)` })
  )
]);

export const CreateGcpConnectionSchema = ValidateGcpConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.GCP)
);

export const UpdateGcpConnectionSchema = z
  .object({
    // Workload identity federation first: zod strips unknown keys, so the impersonation schema would
    // otherwise match a federation payload and drop its provider
    credentials: z
      .union([
        GcpConnectionWorkloadIdentityFederationInputCredentialsSchema,
        GcpConnectionServiceAccountImpersonationCredentialsSchema
      ])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.GCP).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.GCP));

export const GcpConnectionListItemSchema = z
  .object({
    name: z.literal("GCP"),
    app: z.literal(AppConnectionProvider.GCP),
    // the below is preferable but currently breaks with our zod to json schema parser
    // methods: z.tuple([z.literal(GitHubConnectionMethod.App), z.literal(GitHubConnectionMethod.OAuth)]),
    methods: z.nativeEnum(GcpConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.GCP] }));
