import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { OVHConnectionMethod } from "./ovh-connection-enums";

const OkmsDomainSchema = z
  .string()
  .trim()
  .min(1, "OVHcloud KMS domain required")
  .max(512, "OVHcloud KMS domain cannot exceed 512 characters")
  .url("OVHcloud KMS domain must be a valid URL (e.g. https://eu-west-rbx.okms.ovh.net)")
  .describe(AppConnections.CREDENTIALS.OVH.okmsDomain);
const OkmsIdSchema = z
  .string()
  .trim()
  .min(1, "OVHcloud KMS ID required")
  .uuid("OVHcloud KMS ID must be a UUID (e.g. 734b9b45-8b1a-469c-b140-b10bd6540017)")
  .describe(AppConnections.CREDENTIALS.OVH.okmsId);

export const OvhConnectionCertificateCredentialsSchema = z.object({
  privateKey: z.string().trim().min(1, "Private key required").describe(AppConnections.CREDENTIALS.OVH.privateKey),
  certificate: z.string().trim().min(1, "Certificate required").describe(AppConnections.CREDENTIALS.OVH.certificate),
  okmsDomain: OkmsDomainSchema,
  okmsId: OkmsIdSchema
});

export const OvhConnectionTokenCredentialsSchema = z.object({
  token: z
    .string()
    .trim()
    .min(1, "Token required")
    .max(8192, "Token cannot exceed 8192 characters")
    .describe(AppConnections.CREDENTIALS.OVH.token),
  okmsDomain: OkmsDomainSchema,
  okmsId: OkmsIdSchema
});

const BaseOvhConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OVH) });

export const OvhConnectionSchema = z.intersection(
  BaseOvhConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(OVHConnectionMethod.Certificate),
      credentials: OvhConnectionCertificateCredentialsSchema
    }),
    z.object({
      method: z.literal(OVHConnectionMethod.Token),
      credentials: OvhConnectionTokenCredentialsSchema
    })
  ])
);

export const SanitizedOvhConnectionSchema = z.discriminatedUnion("method", [
  BaseOvhConnectionSchema.extend({
    method: z.literal(OVHConnectionMethod.Certificate),
    credentials: OvhConnectionCertificateCredentialsSchema.pick({
      okmsDomain: true,
      okmsId: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OVH]} (Certificate)` })),
  BaseOvhConnectionSchema.extend({
    method: z.literal(OVHConnectionMethod.Token),
    credentials: OvhConnectionTokenCredentialsSchema.pick({
      okmsDomain: true,
      okmsId: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OVH]} (Token)` }))
]);

export const ValidateOvhConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OVHConnectionMethod.Certificate)
      .describe(AppConnections.CREATE(AppConnectionProvider.OVH).method),
    credentials: OvhConnectionCertificateCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OVH).credentials
    )
  }),
  z.object({
    method: z.literal(OVHConnectionMethod.Token).describe(AppConnections.CREATE(AppConnectionProvider.OVH).method),
    credentials: OvhConnectionTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OVH).credentials
    )
  })
]);

export const CreateOvhConnectionSchema = ValidateOvhConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.OVH)
);

export const UpdateOvhConnectionSchema = z
  .object({
    credentials: z
      .union([OvhConnectionCertificateCredentialsSchema, OvhConnectionTokenCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.OVH).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.OVH));

export const OvhConnectionListItemSchema = z
  .object({
    name: z.literal("OVHcloud"),
    app: z.literal(AppConnectionProvider.OVH),
    methods: z.nativeEnum(OVHConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.OVH] }));
