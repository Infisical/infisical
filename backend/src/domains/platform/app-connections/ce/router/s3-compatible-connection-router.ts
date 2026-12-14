import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateS3CompatibleConnectionSchema,
  SanitizedS3CompatibleConnectionSchema,
  UpdateS3CompatibleConnectionSchema
} from "../models/providers/s3-compatible/s3-compatible-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
