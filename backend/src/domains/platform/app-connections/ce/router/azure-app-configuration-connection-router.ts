import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAzureAppConfigurationConnectionSchema,
  SanitizedAzureAppConfigurationConnectionSchema,
  UpdateAzureAppConfigurationConnectionSchema
} from "../models/providers/azure-app-configuration/azure-app-configuration-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
