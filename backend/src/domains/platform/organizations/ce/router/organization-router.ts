import { z } from "zod";

import { IncidentContactsSchema } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TIncidentContactsService } from "../services/incident-contacts/service";
import { TOrganizationsService } from "../services/organizations/service";
import { OrgWithSubOrgsSchema, sanitizedOrganizationSchema } from "./organization-schemas";

// What the org's own routes need, handed in where they are mounted. Routes never read from server.services.
export type TOrganizationRouterDeps = {
  organizationsService: TOrganizationsService;
  incidentContactsService: TIncidentContactsService;
  // The audit log settings cache keeps whether the org is on the new privilege system; it must not outlive an upgrade.
  auditLogSettingsCache: { invalidate(orgId: string): Promise<void> };
};

// Org reads and incident contacts, mounted at /api/v1/organization beside the legacy router.
export const registerOrganizationRouter = async (
  server: FastifyZodProvider,
  {
    organizationsService,
    incidentContactsService
  }: Pick<TOrganizationRouterDeps, "organizationsService" | "incidentContactsService">
) => {
  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizations",
      response: {
        200: z.object({
          organizations: sanitizedOrganizationSchema
            .extend({
              orgAuthMethod: z.string(),
              userRole: z.string(),
              userJoinedAt: z.date()
            })
            .array()
        })
      }
    },
    // Not open to AuthMode.OAUTH: with no org in context nothing narrows the result, so a token issued
    // for one org would enumerate every org the user belongs to.
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const organizations = await organizationsService.listUserOrganizations(req.actor.id);
      return { organizations };
    }
  });

  // Root orgs the user can reach, each with its reachable sub-orgs (id, name, slug only).
  server.route({
    method: "GET",
    url: "/accessible-with-sub-orgs",
    config: {
      rateLimit: readLimit,
      skipOrgBlocklistCheck: true
    },
    schema: {
      operationId: "listAccessibleOrganizationsWithSubOrgs",
      response: {
        200: z.object({
          organizations: OrgWithSubOrgsSchema.array()
        })
      }
    },
    // Not open to AuthMode.OAUTH: with no org in context nothing narrows the result, so a token issued
    // for one org would enumerate every org the user belongs to.
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const organizations = await organizationsService.listUserOrganizationsWithSubOrgs(req.actor.id);
      return { organizations };
    }
  });

  server.route({
    method: "GET",
    url: "/:organizationId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getOrganizationById",
      params: z.object({
        organizationId: z.string().trim()
      }),
      response: {
        200: z.object({
          organization: sanitizedOrganizationSchema.extend({
            pamProjectId: z.string().nullable()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const organization = await organizationsService.getOrganization({
        actor: req.actor,
        orgId: req.params.organizationId
      });
      return { organization };
    }
  });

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
      const contacts = await incidentContactsService.list({ actor: req.actor, orgId: req.params.organizationId });
      return { incidentContactsOrg: contacts.map((contact) => contact.toJSON()) };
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
      body: z.object({ email: z.string().email().trim() }),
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

// Mounted at /api/v2/organizations beside the legacy router.
export const registerOrganizationV2Router = async (
  server: FastifyZodProvider,
  {
    organizationsService,
    auditLogSettingsCache
  }: Pick<TOrganizationRouterDeps, "organizationsService" | "auditLogSettingsCache">
) => {
  server.route({
    method: "POST",
    url: "/privilege-system-upgrade",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "upgradePrivilegeSystem",
      response: {
        200: z.object({
          organization: sanitizedOrganizationSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const organization = await organizationsService.upgradePrivilegeSystem({
        actor: req.actor,
        orgId: req.actor.orgId
      });
      // Denials are only recorded on the new privilege system, so a stale cache would miss the ones right after.
      await auditLogSettingsCache.invalidate(req.actor.org.id);
      return { organization };
    }
  });
};

// Mounted at /api/v2/users beside the legacy user router.
export const registerUserOrganizationsRouter = async (
  server: FastifyZodProvider,
  { organizationsService }: Pick<TOrganizationRouterDeps, "organizationsService">
) => {
  server.route({
    method: "GET",
    url: "/me/organizations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listUserOrganizations",
      description: "Return organizations that current user is part of",
      response: {
        200: z.object({
          organizations: sanitizedOrganizationSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.API_KEY]),
    handler: async (req) => {
      const organizations = await organizationsService.listUserOrganizations(req.actor.id);
      return { organizations };
    }
  });
};
