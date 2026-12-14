import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateCloud66ConnectionSchema,
  SanitizedCloud66ConnectionSchema,
  UpdateCloud66ConnectionSchema
} from "../models/providers/cloud-66/cloud-66-connection-schemas";
import { TCloud66Stack } from "../models/providers/cloud-66/cloud-66-connection-types";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerCloud66ConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Cloud66,
    server,
    sanitizedResponseSchema: SanitizedCloud66ConnectionSchema,
    createSchema: CreateCloud66ConnectionSchema,
    updateSchema: UpdateCloud66ConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/stacks`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloud66Stacks",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const stacks: TCloud66Stack[] = await services.providers.cloud66.listStacks(connectionId, req.actor);

      return stacks;
    }
  });
};
