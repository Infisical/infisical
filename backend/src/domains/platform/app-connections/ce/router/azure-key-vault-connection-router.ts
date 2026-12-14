import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAzureKeyVaultConnectionSchema,
  SanitizedAzureKeyVaultConnectionSchema,
  UpdateAzureKeyVaultConnectionSchema
} from "../models/providers/azure-key-vault/azure-key-vault-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
