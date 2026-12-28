import { z } from "zod";

import { IncidentContactsSchema } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TIncidentContactRouterDeps } from "./types";

// Mounted at /api/v1/organization beside the legacy router.
export const registerIncidentContactRouter = async (
  server: FastifyZodProvider,
  { incidentContactsService }: TIncidentContactRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/:organizationId/incidentContactOrg",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizationIncidentContacts",
      params: z.object({ organizationId: z.string().trim() }),
      response: {
        200: z.object({
          incidentContactsOrg: IncidentContactsSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      return {
        incidentContactsOrg: (
          await incidentContactsService.list({ actor: req.actor, orgId: req.params.organizationId })
        ).map((contact) => contact.toJSON())
      };
    }
  });

  server.route({
    method: "POST",
    url: "/:organizationId/incidentContactOrg",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createOrganizationIncidentContact",
      params: z.object({ organizationId: z.string().trim() }),
      body: z.object({ email: z.string().email().trim().max(255) }),
      response: {
        200: z.object({
          incidentContactsOrg: IncidentContactsSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const contact = await incidentContactsService.create({
        actor: req.actor,
        orgId: req.params.organizationId,
        email: req.body.email
      });
      return { incidentContactsOrg: contact.toJSON() };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:organizationId/incidentContactOrg/:incidentContactId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteOrganizationIncidentContact",
      params: z.object({ organizationId: z.string().trim(), incidentContactId: z.string().trim() }),
      response: {
        200: z.object({
          incidentContactsOrg: IncidentContactsSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const contact = await incidentContactsService.delete({
        actor: req.actor,
        orgId: req.params.organizationId,
        incidentContactId: req.params.incidentContactId
      });
      return { incidentContactsOrg: contact.toJSON() };
    }
  });
};
