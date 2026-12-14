import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateKempLoadMasterConnectionSchema,
  SanitizedKempLoadMasterConnectionSchema,
  UpdateKempLoadMasterConnectionSchema
} from "../models/providers/kemp-loadmaster/kemp-loadmaster-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
