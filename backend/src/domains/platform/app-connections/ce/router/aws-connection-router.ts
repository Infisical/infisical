import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import { AppConnectionProvider, AWSRegion } from "../models/app-connection-enums";
import {
  CreateAwsConnectionSchema,
  SanitizedAwsConnectionSchema,
  UpdateAwsConnectionSchema
} from "../models/providers/aws/aws-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerAwsConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AWS,
    server,
    sanitizedResponseSchema: SanitizedAwsConnectionSchema,
    createSchema: CreateAwsConnectionSchema,
    updateSchema: UpdateAwsConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/kms-keys`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAwsKmsKeys",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        region: z.nativeEnum(AWSRegion),
        destination: z.enum([SecretSync.AWSParameterStore, SecretSync.AWSSecretsManager])
      }),
      response: {
        200: z.object({
          kmsKeys: z.object({ alias: z.string(), id: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const kmsKeys = await services.providers.aws.listKmsKeys(
        {
          connectionId,
          ...req.query
        },
        req.actor
      );

      return { kmsKeys };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/users`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAwsIamUsers",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          iamUsers: z
            .object({
              UserName: z.string(),
              Arn: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const iamUsers = await services.providers.aws.listIamUsers(
        {
          connectionId
        },
        req.actor
      );

      return {
        iamUsers: iamUsers.map((user) => ({
          UserName: user.UserName ?? "",
          Arn: user.Arn ?? ""
        }))
      };
    }
  });
};
