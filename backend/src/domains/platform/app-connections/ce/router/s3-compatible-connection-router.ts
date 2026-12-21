import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateS3CompatibleConnectionSchema,
  SanitizedS3CompatibleConnectionSchema,
  UpdateS3CompatibleConnectionSchema
} from "./schemas/s3-compatible-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerS3CompatibleConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.S3Compatible,
    server,
    sanitizedResponseSchema: SanitizedS3CompatibleConnectionSchema,
    createSchema: CreateS3CompatibleConnectionSchema,
    updateSchema: UpdateS3CompatibleConnectionSchema
  });
};
