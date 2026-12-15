import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { PortainerConnectionMethod } from "../../models/providers/portainer/portainer-connection-enums";
import {
  PortainerConnectionApiTokenCredentialsSchema,
  ValidatePortainerConnectionCredentialsSchema
} from "../../models/providers/portainer/portainer-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BasePortainerConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Portainer)
});

export const SanitizedPortainerConnectionSchema = z.discriminatedUnion("method", [
  BasePortainerConnectionSchema.extend({
    method: z.literal(PortainerConnectionMethod.ApiToken),
    credentials: PortainerConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Portainer]} (API Token)` }))
]);

export const CreatePortainerConnectionSchema = ValidatePortainerConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Portainer, { supportsGateways: true })
);

export const UpdatePortainerConnectionSchema = z
  .object({
    credentials: PortainerConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Portainer).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Portainer, { supportsGateways: true }));

export const PortainerConnectionListItemSchema = z
  .object({
    name: z.literal("Portainer"),
    app: z.literal(AppConnectionProvider.Portainer),
    methods: z.nativeEnum(PortainerConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Portainer] }));
