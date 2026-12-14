import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateSnowflakeConnectionSchema,
  SanitizedSnowflakeConnectionSchema,
  UpdateSnowflakeConnectionSchema
} from "../models/providers/snowflake/snowflake-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerSnowflakeConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Snowflake,
    server,
    sanitizedResponseSchema: SanitizedSnowflakeConnectionSchema,
    createSchema: CreateSnowflakeConnectionSchema,
    updateSchema: UpdateSnowflakeConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/databases`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listSnowflakeDatabases",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          databases: z.object({ name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const databases = await services.providers.snowflake.listDatabases(connectionId, req.actor);

      return { databases };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/schemas`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listSnowflakeSchemas",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        database: z.string().min(1)
      }),
      response: {
        200: z.object({
          schemas: z.object({ name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { database }
      } = req;

      const schemas = await services.providers.snowflake.listSchemas(connectionId, database, req.actor);

      return { schemas };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/users`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listSnowflakeUsers",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          users: z.object({ name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const users = await services.providers.snowflake.listUsers(connectionId, req.actor);

      return { users };
    }
  });
};
