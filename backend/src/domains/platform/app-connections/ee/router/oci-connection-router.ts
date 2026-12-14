import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../../ce/models/app-connection-enums";
import { registerAppConnectionEndpoints } from "../../ce/router/app-connection-endpoints";
import { TAppConnectionRouterServices } from "../../ce/router/types";
import {
  CreateOCIConnectionSchema,
  SanitizedOCIConnectionSchema,
  UpdateOCIConnectionSchema
} from "../models/providers/oci/oci-connection-schemas";

export const registerOCIConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.OCI,
    server,
    sanitizedResponseSchema: SanitizedOCIConnectionSchema,
    createSchema: CreateOCIConnectionSchema,
    updateSchema: UpdateOCIConnectionSchema
  });

  // The following endpoints are for internal Infisical App use only and not part of the public API
  server.route({
    method: "GET",
    url: `/:connectionId/compartments`,
    config: {
      rateLimit: readLimit
    },
    schema: {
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

      const compartments = await services.providers.oci.listCompartments(connectionId, req.actor);
      return compartments;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/vaults`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        compartmentOcid: z.string().min(1, "Compartment OCID required")
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            displayName: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { compartmentOcid } = req.query;

      const vaults = await services.providers.oci.listVaults({ connectionId, compartmentOcid }, req.actor);
      return vaults;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/vault-keys`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        compartmentOcid: z.string().min(1, "Compartment OCID required"),
        vaultOcid: z.string().min(1, "Vault OCID required")
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            displayName: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { compartmentOcid, vaultOcid } = req.query;

      const keys = await services.providers.oci.listVaultKeys({ connectionId, compartmentOcid, vaultOcid }, req.actor);
      return keys;
    }
  });
};
