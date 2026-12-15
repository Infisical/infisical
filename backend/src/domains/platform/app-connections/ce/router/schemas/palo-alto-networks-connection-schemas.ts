import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { PaloAltoNetworksConnectionMethod } from "../../models/providers/palo-alto-networks/palo-alto-networks-connection-enums";
import {
  PaloAltoNetworksConnectionBasicAuthCredentialsSchema,
  ValidatePaloAltoNetworksConnectionCredentialsSchema
} from "../../models/providers/palo-alto-networks/palo-alto-networks-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BasePaloAltoNetworksConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.PaloAltoNetworks)
});

export const SanitizedPaloAltoNetworksConnectionSchema = z.discriminatedUnion("method", [
  BasePaloAltoNetworksConnectionSchema.extend({
    method: z.literal(PaloAltoNetworksConnectionMethod.BasicAuth),
    credentials: PaloAltoNetworksConnectionBasicAuthCredentialsSchema.pick({
      hostname: true,
      port: true,
      username: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.PaloAltoNetworks]} (Basic Auth)` })
  )
]);

export const CreatePaloAltoNetworksConnectionSchema = ValidatePaloAltoNetworksConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.PaloAltoNetworks, {
    supportsGateways: true
  })
);

export const UpdatePaloAltoNetworksConnectionSchema = z
  .object({
    credentials: PaloAltoNetworksConnectionBasicAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.PaloAltoNetworks).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.PaloAltoNetworks, {
      supportsGateways: true
    })
  );

export const PaloAltoNetworksConnectionListItemSchema = z
  .object({
    name: z.literal("Palo Alto Networks"),
    app: z.literal(AppConnectionProvider.PaloAltoNetworks),
    methods: z.nativeEnum(PaloAltoNetworksConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.PaloAltoNetworks] }));
