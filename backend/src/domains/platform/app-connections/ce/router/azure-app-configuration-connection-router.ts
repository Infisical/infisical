import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateAzureAppConfigurationConnectionSchema,
  SanitizedAzureAppConfigurationConnectionSchema,
  UpdateAzureAppConfigurationConnectionSchema
} from "./schemas/azure-app-configuration-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerAzureAppConfigurationConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AzureAppConfiguration,
    server,
    sanitizedResponseSchema: SanitizedAzureAppConfigurationConnectionSchema,
    createSchema: CreateAzureAppConfigurationConnectionSchema,
    updateSchema: UpdateAzureAppConfigurationConnectionSchema
  });
};
