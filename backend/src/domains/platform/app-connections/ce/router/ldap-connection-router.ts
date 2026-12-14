import { z } from "zod";

import { ApiDocsTags } from "@app/lib/api-docs/tags";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateLdapConnectionSchema,
  SanitizedLdapConnectionSchema,
  UpdateLdapConnectionSchema
} from "../models/providers/ldap/ldap-connection-schemas";
import {
  DIRECTORY_MACHINE_LIST_DEFAULT_LIMIT,
  DIRECTORY_MACHINE_LIST_MAX_LIMIT
} from "../models/providers/ldap/ldap-directory-limits";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerLdapConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.LDAP,
    server,
    sanitizedResponseSchema: SanitizedLdapConnectionSchema,
    createSchema: CreateLdapConnectionSchema,
    updateSchema: UpdateLdapConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/machines`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listLdapDirectoryMachines",
      params: z.object({
        connectionId: z.string().uuid().describe("The ID of the LDAP Connection to list machines from.")
      }),
      querystring: z.object({
        search: z
          .string()
          .trim()
          .max(255)
          .optional()
          .describe("Filter machines whose name or DNS host name begins with this value."),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(DIRECTORY_MACHINE_LIST_MAX_LIMIT)
          .default(DIRECTORY_MACHINE_LIST_DEFAULT_LIMIT)
          .describe("The maximum number of machines to return.")
      }),
      response: {
        200: z.object({
          machines: z
            .object({
              hostname: z.string().describe("The machine's DNS host name, or its common name if it has none.")
            })
            .array()
            .describe("Machines read from the directory, offered as suggestions for a sync's target host.")
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { search, limit } = req.query;
      const machines = await services.providers.ldap.listMachines(connectionId, { search, limit }, req.actor);
      return { machines };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/groups`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listLdapDirectoryGroups",
      tags: [ApiDocsTags.AppConnections],
      description:
        "Search the Active Directory security groups an LDAP connection can read, for example to find the SIDs that a Microsoft Autoenrollment profile's allowedGroupSids takes. Requires permission to connect the LDAP connection.",
      params: z.object({
        connectionId: z.string().uuid().describe("The ID of the LDAP Connection to search groups in.")
      }),
      querystring: z.object({
        search: z
          .string()
          .trim()
          .max(64)
          .optional()
          .describe("Text the group name contains. Up to 50 groups are returned.")
      }),
      response: {
        200: z.object({
          groups: z
            .object({ sid: z.string(), name: z.string() })
            .array()
            .describe("Active Directory security groups, with their security identifier (SID) and name."),
          isTruncated: z.boolean().describe("Whether more groups match than were returned.")
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) =>
      services.providers.ldap.listGroups(req.params.connectionId, { search: req.query.search }, req.actor)
  });
};
