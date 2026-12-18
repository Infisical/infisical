import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { LinearConnectionMethod } from "../../models/providers/linear/linear-connection-enums";
import {
  LinearConnectionApiKeyCredentialsSchema,
  ValidateLinearConnectionCredentialsSchema,
  BaseLinearConnectionSchema
} from "../../models/providers/linear/linear-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const SanitizedLinearConnectionSchema = z.discriminatedUnion("method", [
  BaseLinearConnectionSchema.extend({
    method: z.literal(LinearConnectionMethod.ApiKey),
    credentials: LinearConnectionApiKeyCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Linear]} (API Key)` }))
]);

export const CreateLinearConnectionSchema = ValidateLinearConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Linear)
);

export const UpdateLinearConnectionSchema = z
  .object({
    credentials: LinearConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Linear).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Linear));

export const LinearConnectionListItemSchema = z
  .object({
    name: z.literal("Linear"),
    app: z.literal(AppConnectionProvider.Linear),
    methods: z.nativeEnum(LinearConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Linear] }));
