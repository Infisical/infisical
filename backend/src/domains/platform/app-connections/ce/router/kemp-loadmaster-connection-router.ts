import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateKempLoadMasterConnectionSchema,
  SanitizedKempLoadMasterConnectionSchema,
  UpdateKempLoadMasterConnectionSchema
} from "./schemas/kemp-loadmaster-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerKempLoadMasterConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.KempLoadMaster,
    server,
    sanitizedResponseSchema: SanitizedKempLoadMasterConnectionSchema,
    createSchema: CreateKempLoadMasterConnectionSchema,
    updateSchema: UpdateKempLoadMasterConnectionSchema
  });
};
