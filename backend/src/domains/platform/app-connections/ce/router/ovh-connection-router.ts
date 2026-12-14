import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateOvhConnectionSchema,
  SanitizedOvhConnectionSchema,
  UpdateOvhConnectionSchema
} from "../models/providers/ovh/ovh-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerOvhConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.OVH,
    server,
    sanitizedResponseSchema: SanitizedOvhConnectionSchema,
    createSchema: CreateOvhConnectionSchema,
    updateSchema: UpdateOvhConnectionSchema
  });
};
