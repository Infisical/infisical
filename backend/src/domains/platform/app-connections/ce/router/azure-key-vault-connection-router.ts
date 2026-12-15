import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateAzureKeyVaultConnectionSchema,
  SanitizedAzureKeyVaultConnectionSchema,
  UpdateAzureKeyVaultConnectionSchema
} from "./schemas/azure-key-vault-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerAzureKeyVaultConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AzureKeyVault,
    server,
    sanitizedResponseSchema: SanitizedAzureKeyVaultConnectionSchema,
    createSchema: CreateAzureKeyVaultConnectionSchema,
    updateSchema: UpdateAzureKeyVaultConnectionSchema
  });
};
