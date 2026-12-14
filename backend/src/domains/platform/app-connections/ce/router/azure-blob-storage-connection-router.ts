import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAzureBlobStorageConnectionSchema,
  SanitizedAzureBlobStorageConnectionSchema,
  UpdateAzureBlobStorageConnectionSchema
} from "../models/providers/azure-blob-storage/azure-blob-storage-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
