import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateAzureBlobStorageConnectionSchema,
  SanitizedAzureBlobStorageConnectionSchema,
  UpdateAzureBlobStorageConnectionSchema
} from "./schemas/azure-blob-storage-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerAzureBlobStorageConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AzureBlobStorage,
    server,
    sanitizedResponseSchema: SanitizedAzureBlobStorageConnectionSchema,
    createSchema: CreateAzureBlobStorageConnectionSchema,
    updateSchema: UpdateAzureBlobStorageConnectionSchema
  });
};
