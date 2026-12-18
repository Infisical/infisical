import { z } from "zod";

import { OrganizationsSchema, ProjectType } from "@app/db/schemas";
import { sanitizedOrganizationSchema, TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TOrgSsoMethods } from "../services/dependencies";

const OrgWithSubOrgsSchema = sanitizedOrganizationSchema.extend({
  // The org's active SSO method (saml, oidc or ldap), or empty when it has none.
  orgAuthMethod: z.string(),
  userJoinedAt: z.date().optional().nullable(),
  subOrganizations: OrganizationsSchema.pick({
    id: true,
    name: true,
    slug: true
  })
    .extend({ userJoinedAt: z.date().optional().nullable() })
    .array()
});

const withOrgAuthMethods = async <T extends { id: string }>(orgSsoMethods: TOrgSsoMethods, orgs: T[]) => {
  const authMethods = await orgSsoMethods.findOrgAuthMethods(orgs.map((org) => org.id));
  return orgs.map((org) => ({ ...org, orgAuthMethod: authMethods.get(org.id) ?? "" }));
};

// Passed in at mount. Routes never read from server.services.
export type TOrganizationRouterDeps = {
  organizationsService: TOrganizationsService;
  orgSsoMethods: TOrgSsoMethods;
  projectsService: Pick<TProjectsService, "findNewestProjectId">;
  // Holds whether the org is on the new privilege system, so an upgrade has to invalidate it.
  auditLogSettingsCache: { invalidate(orgId: string): Promise<void> };
};

// Mounted at /api/v1/organization beside the legacy router.
export const registerOrganizationRouter = async (
  server: FastifyZodProvider,
  {
    organizationsService,
    orgSsoMethods,
    projectsService
  }: Pick<TOrganizationRouterDeps, "organizationsService" | "orgSsoMethods" | "projectsService">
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
    // No AuthMode.OAUTH: there's no org to narrow by, so a token issued for one org would list all the user's orgs.
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const organizations = await organizationsService.listUserOrganizations(req.actor.id);
      return { organizations: await withOrgAuthMethods(orgSsoMethods, organizations) };
    }
  });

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
    // No AuthMode.OAUTH: there's no org to narrow by, so a token issued for one org would list all the user's orgs.
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const organizations = await organizationsService.listUserOrganizationsWithSubOrgs(req.actor.id);
      return { organizations: await withOrgAuthMethods(orgSsoMethods, organizations) };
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
      const pamProjectId = await projectsService.findNewestProjectId({
        orgId: organization.id,
        type: ProjectType.PAM
      });
      return { organization: { ...organization, pamProjectId } };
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
