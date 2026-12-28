import { ExternalKmsAzureSchema, KmsProviders } from "@app/ee/services/external-kms/providers/model";

import { registerExternalKmsEndpoints } from "./external-kms-endpoints";

export const registerAzureKmsRouter = async (server: FastifyZodProvider) => {
  registerExternalKmsEndpoints({
    server,
    provider: KmsProviders.Azure,
    createSchema: ExternalKmsAzureSchema,
    updateSchema: ExternalKmsAzureSchema.partial()
  });
};
