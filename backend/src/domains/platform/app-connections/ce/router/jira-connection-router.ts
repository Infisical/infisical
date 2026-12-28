import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateJiraConnectionSchema,
  SanitizedJiraConnectionSchema,
  UpdateJiraConnectionSchema
} from "./schemas/jira-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerJiraConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Jira,
    server,
    sanitizedResponseSchema: SanitizedJiraConnectionSchema,
    createSchema: CreateJiraConnectionSchema,
    updateSchema: UpdateJiraConnectionSchema
  });
};
