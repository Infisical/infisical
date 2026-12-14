import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateMicrosoftIntuneConnectionSchema,
  SanitizedMicrosoftIntuneConnectionSchema,
  UpdateMicrosoftIntuneConnectionSchema
} from "../models/providers/microsoft-intune/microsoft-intune-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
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
