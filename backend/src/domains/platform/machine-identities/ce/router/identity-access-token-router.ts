import { z } from "zod";

import { ApiDocsTags, UNIVERSAL_AUTH } from "@app/lib/api-docs";
import {
  readClientCertificateHeader,
  TClientCertificateHeaderKeys
} from "@app/lib/certificates/client-certificate-header";
import { writeLimit } from "@app/server/config/rateLimiter";

import { TAccessTokenService } from "../services/dependencies";
import { accessTokenResponseSchema } from "./helpers/access-token-response-schema";

export type TIdentityAccessTokenRouterServices = {
  accessTokenService: Pick<TAccessTokenService, "renew" | "revoke">;
  clientCertificateHeaderKeys: TClientCertificateHeaderKeys;
};

// Mounted at /api/v1/auth beside the legacy auth routers.
export const registerIdentityAccessTokenRouter = async (
  server: FastifyZodProvider,
  { accessTokenService, clientCertificateHeaderKeys }: TIdentityAccessTokenRouterServices
) => {
  server.route({
    url: "/token/renew",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "renewIdentityAccessToken",
      tags: [ApiDocsTags.UniversalAuth],
      description: "Renew machine identity access token",
      body: z.object({
        accessToken: z.string().trim().describe(UNIVERSAL_AUTH.RENEW_ACCESS_TOKEN.accessToken)
      }),
      response: {
        200: accessTokenResponseSchema()
      }
    },
    handler: async (req) => {
      const { accessToken, expiresIn, accessTokenMaxTTL } = await accessTokenService.renew({
        accessToken: req.body.accessToken,
        clientCertificate: readClientCertificateHeader(req.headers, clientCertificateHeaderKeys)
      });
      return {
        accessToken,
        tokenType: "Bearer" as const,
        expiresIn,
        accessTokenMaxTTL
      };
    }
  });

  server.route({
    url: "/token/revoke",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "revokeIdentityAccessToken",
      tags: [ApiDocsTags.UniversalAuth],
      description: "Revoke machine identity access token",
      body: z.object({
        accessToken: z.string().trim().describe(UNIVERSAL_AUTH.REVOKE_ACCESS_TOKEN.accessToken)
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    handler: async (req) => {
      await accessTokenService.revoke(req.body.accessToken);
      return {
        message: "Successfully revoked access token"
      };
    }
  });
};
