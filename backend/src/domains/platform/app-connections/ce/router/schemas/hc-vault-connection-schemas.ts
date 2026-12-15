import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { HCVaultConnectionMethod } from "../../models/providers/hc-vault/hc-vault-connection-enums";
import {
  HCVaultConnectionAccessTokenCredentialsSchema,
  HCVaultConnectionAppRoleCredentialsSchema,
  ValidateHCVaultConnectionCredentialsSchema
} from "../../models/providers/hc-vault/hc-vault-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseHCVaultConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.HCVault) });

export const SanitizedHCVaultConnectionSchema = z.discriminatedUnion("method", [
  BaseHCVaultConnectionSchema.extend({
    method: z.literal(HCVaultConnectionMethod.AccessToken),
    credentials: HCVaultConnectionAccessTokenCredentialsSchema.pick({
      namespace: true,
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.HCVault]} (Access Token)` })),
  BaseHCVaultConnectionSchema.extend({
    method: z.literal(HCVaultConnectionMethod.AppRole),
    credentials: HCVaultConnectionAppRoleCredentialsSchema.pick({
      namespace: true,
      instanceUrl: true,
      roleId: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.HCVault]} (App Role)` }))
]);

export const CreateHCVaultConnectionSchema = ValidateHCVaultConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.HCVault, { supportsGateways: true })
);

export const UpdateHCVaultConnectionSchema = z
  .object({
    credentials: z
      .union([HCVaultConnectionAccessTokenCredentialsSchema, HCVaultConnectionAppRoleCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.HCVault).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.HCVault, { supportsGateways: true }));

export const HCVaultConnectionListItemSchema = z
  .object({
    name: z.literal("HCVault"),
    app: z.literal(AppConnectionProvider.HCVault),
    methods: z.nativeEnum(HCVaultConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.HCVault] }));
