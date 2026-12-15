import { AppConnectionProvider } from "../models/app-connection-enums";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateMicrosoftIntuneConnectionSchema,
  SanitizedMicrosoftIntuneConnectionSchema,
  UpdateMicrosoftIntuneConnectionSchema
} from "./schemas/microsoft-intune-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerMicrosoftIntuneConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.MicrosoftIntune,
    server,
    sanitizedResponseSchema: SanitizedMicrosoftIntuneConnectionSchema,
    createSchema: CreateMicrosoftIntuneConnectionSchema,
    updateSchema: UpdateMicrosoftIntuneConnectionSchema
  });
};
