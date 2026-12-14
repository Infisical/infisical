import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateJiraConnectionSchema,
  SanitizedJiraConnectionSchema,
  UpdateJiraConnectionSchema
} from "../models/providers/jira/jira-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
