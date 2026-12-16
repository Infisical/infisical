import z from "zod";

import { AppConnections } from "../../../ce/models/app-connection-api-docs";
import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../../ce/models/app-connection-maps";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../../ce/router/schemas/app-connection-schemas";
import { ChefConnectionMethod } from "../../models/providers/chef/chef-connection-enums";
import {
  ChefConnectionUserKeyCredentialsSchema,
  ValidateChefConnectionCredentialsSchema,
  BaseChefConnectionSchema
} from "../../models/providers/chef/chef-connection-schemas";

export const SanitizedChefConnectionSchema = z.discriminatedUnion("method", [
  BaseChefConnectionSchema.extend({
    method: z.literal(ChefConnectionMethod.UserKey),
    credentials: ChefConnectionUserKeyCredentialsSchema.pick({ serverUrl: true, orgName: true, userName: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Chef]} (User Key)` }))
]);

export const CreateChefConnectionSchema = ValidateChefConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Chef, {
    supportsGateways: true
  })
);

export const UpdateChefConnectionSchema = z
  .object({
    credentials: ChefConnectionUserKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Chef).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Chef, {
      supportsGateways: true
    })
  );

export const ChefConnectionListItemSchema = z
  .object({
    name: z.literal("Chef"),
    app: z.literal(AppConnectionProvider.Chef),
    methods: z.nativeEnum(ChefConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Chef] }));
