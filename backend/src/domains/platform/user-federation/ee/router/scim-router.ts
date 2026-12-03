import { z } from "zod";

import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  StateConflictError
} from "@app/domains/lib/errors";
import { AuthMode } from "@app/lib/auth/actor-types";
import { ScimRequestError } from "@app/lib/errors";
import { recordScimOperationMetric, ScimOperation } from "@app/lib/telemetry/metrics";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { isScimRefusal } from "../services/helpers/scim-errors";
import { TScimRouterDeps } from "./types";

const ScimUserSchema = z.object({
  schemas: z.array(z.string()),
  id: z.string().trim(),
  userName: z.string().trim(),
  name: z
    .object({
      familyName: z.string().trim().optional(),
      givenName: z.string().trim().optional()
    })
    .optional(),
  emails: z
    .array(
      z.object({
        primary: z.boolean(),
        value: z.string().email(),
        type: z.string().trim().default("work")
      })
    )
    .optional(),
  displayName: z.string().trim(),
  active: z.union([z.boolean(), z.string().transform((v) => v.toLowerCase() === "true")])
});

const ScimGroupSchema = z.object({
  schemas: z.array(z.string()),
  id: z.string().trim(),
  displayName: z.string().trim(),
  members: z
    .array(
      z.object({
        value: z.string(),
        display: z.string().optional()
      })
    )
    .optional(),
  meta: z.object({
    resourceType: z.string().trim()
  })
});

const ScimPatchOperationsSchema = z.array(
  z.union([
    z.object({
      op: z.union([z.literal("remove"), z.literal("Remove")]),
      path: z.string().trim(),
      value: z
        .object({
          value: z.string()
        })
        .array()
        .optional()
    }),
    z.object({
      op: z.union([z.literal("add"), z.literal("Add"), z.literal("replace"), z.literal("Replace")]),
      path: z.string().trim().optional(),
      value: z.any()
    })
  ])
);

const scimStatusOf = (error: Error) => {
  if (error instanceof EntityNotFoundError) return 404;
  if (error instanceof PermissionDeniedError) return 403;
  if (error instanceof StateConflictError) return 409;
  if (error instanceof AuthenticationRefusedError) return 401;
  return 400;
};

// Identity providers parse the SCIM error body (RFC 7644 section 3.12), so a refusal the services mark for it is
// answered in it. Everything else keeps the house envelope legacy SCIM answered it in.
const toScimRequestError = (error: unknown) => {
  if (!isScimRefusal(error)) return error;
  return new ScimRequestError({
    detail: error.message,
    status: scimStatusOf(error),
    scimType: error.details.scimType,
    mutability: error.details.mutability,
    error
  });
};

// The failure is recorded as the SCIM error it is answered with, so the metric's error type matches the response.
const withScimMetric = async <T>(operation: ScimOperation, orgId: string, work: () => Promise<T>): Promise<T> => {
  const startTime = performance.now();
  try {
    const result = await work();
    recordScimOperationMetric({ startTime, operation, outcome: "success", orgId });
    return result;
  } catch (error) {
    const answered = toScimRequestError(error);
    recordScimOperationMetric({ startTime, operation, outcome: "failure", orgId, error: answered });
    throw answered;
  }
};

// The SCIM 2.0 protocol identity providers call with an org's SCIM token, mounted at /api/v1/scim. User update,
// replace and delete and group delete are still served by the legacy SCIM router at the same prefix.
export const registerScimRouter = async (
  server: FastifyZodProvider,
  { scimUserService, scimGroupService, signUpTelemetry }: TScimRouterDeps
) => {
  server.setErrorHandler((error) => {
    throw toScimRequestError(error);
  });

  // ServiceProviderConfig - SCIM 2.0 discovery endpoint (RFC 7643 Section 5)
  server.route({
    url: "/ServiceProviderConfig",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    schema: {
      operationId: "getScimServiceProviderConfig",
      response: {
        200: z.object({
          schemas: z.array(z.string()),
          documentationUri: z.string().optional(),
          patch: z.object({
            supported: z.boolean()
          }),
          bulk: z.object({
            supported: z.boolean(),
            maxOperations: z.number(),
            maxPayloadSize: z.number()
          }),
          filter: z.object({
            supported: z.boolean(),
            maxResults: z.number()
          }),
          changePassword: z.object({
            supported: z.boolean()
          }),
          sort: z.object({
            supported: z.boolean()
          }),
          etag: z.object({
            supported: z.boolean()
          }),
          authenticationSchemes: z.array(
            z.object({
              type: z.string(),
              name: z.string(),
              description: z.string(),
              specUri: z.string().optional(),
              documentationUri: z.string().optional(),
              primary: z.boolean().optional()
            })
          ),
          meta: z.object({
            resourceType: z.string(),
            location: z.string().optional()
          })
        })
      }
    },
    handler: async () => {
      return {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
        documentationUri: "https://infisical.com/docs/documentation/platform/scim/overview",
        patch: {
          supported: true
        },
        bulk: {
          supported: false,
          maxOperations: 0,
          maxPayloadSize: 0
        },
        filter: {
          supported: true,
          maxResults: 100
        },
        changePassword: {
          supported: false
        },
        sort: {
          supported: false
        },
        etag: {
          supported: false
        },
        authenticationSchemes: [
          {
            type: "oauthbearertoken",
            name: "OAuth Bearer Token",
            description: "Authentication scheme using a bearer token",
            specUri: "https://www.rfc-editor.org/rfc/rfc6750",
            primary: true
          }
        ],
        meta: {
          resourceType: "ServiceProviderConfig"
        }
      };
    }
  });

  server.route({
    url: "/Users",
    method: "GET",
    schema: {
      operationId: "listScimUsers",
      querystring: z.object({
        startIndex: z.coerce.number().default(1),
        count: z.coerce.number().default(20),
        filter: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          Resources: z.array(ScimUserSchema),
          itemsPerPage: z.number(),
          schemas: z.array(z.string()),
          startIndex: z.number(),
          totalResults: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) =>
      scimUserService.listUsers({
        orgId: req.actor.org.id,
        startIndex: req.query.startIndex,
        limit: req.query.count,
        filter: req.query.filter
      })
  });

  server.route({
    url: "/Users/:orgMembershipId",
    method: "GET",
    schema: {
      operationId: "getScimUser",
      params: z.object({
        orgMembershipId: z.string().trim()
      }),
      response: {
        200: ScimUserSchema
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) =>
      scimUserService.getUser({ orgId: req.actor.org.id, orgMembershipId: req.params.orgMembershipId })
  });

  server.route({
    url: "/Users",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createScimUser",
      body: z.object({
        schemas: z.array(z.string()).default(["urn:ietf:params:scim:schemas:core:2.0:User"]),
        userName: z.string().trim(),
        name: z
          .object({
            familyName: z.string().trim().optional(),
            givenName: z.string().trim().optional()
          })
          .optional(),
        emails: z
          .array(
            z.object({
              primary: z.boolean(),
              value: z.string().email()
            })
          )
          .optional(),
        active: z.boolean().default(true)
      }),
      response: {
        200: ScimUserSchema
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) => {
      const orgId = req.actor.org.id;
      const { user, signUp } = await withScimMetric(ScimOperation.CreateUser, orgId, () =>
        scimUserService.createUser({
          orgId,
          externalId: req.body.userName,
          email: req.body.emails?.find((email) => email.primary)?.value,
          firstName: req.body?.name?.givenName,
          lastName: req.body?.name?.familyName,
          active: req.body.active
        })
      );
      if (signUp) {
        signUpTelemetry.recordSignUp({
          distinctId: signUp.username,
          orgId,
          username: signUp.username,
          email: signUp.email,
          signupMethod: "scim"
        });
      }
      return user;
    }
  });

  server.route({
    url: "/Groups",
    method: "POST",
    schema: {
      operationId: "createScimGroup",
      body: z.object({
        schemas: z.array(z.string()).default(["urn:ietf:params:scim:schemas:core:2.0:Group"]),
        displayName: z.string().trim(),
        members: z
          .array(
            z.object({
              value: z.string(),
              // Optional per SCIM (RFC 7643 §4.2) and unused here; some IdPs (e.g. Authentik) omit it.
              display: z.string().optional()
            })
          )
          .optional()
      }),
      response: {
        200: ScimGroupSchema
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) => {
      const orgId = req.actor.org.id;
      return withScimMetric(ScimOperation.CreateGroup, orgId, () =>
        scimGroupService.createGroup({ orgId, displayName: req.body.displayName, members: req.body.members })
      );
    }
  });

  server.route({
    url: "/Groups",
    method: "GET",
    schema: {
      operationId: "listScimGroups",
      querystring: z.object({
        startIndex: z.coerce.number().default(1),
        count: z.coerce.number().default(20),
        filter: z.string().trim().optional(),
        excludedAttributes: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          Resources: z.array(ScimGroupSchema),
          itemsPerPage: z.number(),
          schemas: z.array(z.string()),
          startIndex: z.number(),
          totalResults: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) =>
      scimGroupService.listGroups({
        orgId: req.actor.org.id,
        startIndex: req.query.startIndex,
        filter: req.query.filter,
        limit: req.query.count,
        isMembersExcluded: req.query.excludedAttributes
          ?.split(",")
          .map((s) => s.trim())
          .includes("members")
      })
  });

  server.route({
    url: "/Groups/:groupId",
    method: "GET",
    schema: {
      operationId: "getScimGroup",
      params: z.object({
        groupId: z.string().trim()
      }),
      querystring: z.object({
        excludedAttributes: z.string().trim().optional()
      }),
      response: {
        200: ScimGroupSchema
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) =>
      scimGroupService.getGroup({
        groupId: req.params.groupId,
        orgId: req.actor.org.id,
        isMembersExcluded: req.query.excludedAttributes === "members"
      })
  });

  server.route({
    url: "/Groups/:groupId",
    method: "PUT",
    schema: {
      operationId: "replaceScimGroup",
      params: z.object({
        groupId: z.string().trim()
      }),
      body: z.object({
        // RFC 7644 §3.4.2: schemas can be inferred from the resource endpoint on PUT; some IdPs (e.g. Authentik) omit it.
        schemas: z.array(z.string()).default(["urn:ietf:params:scim:schemas:core:2.0:Group"]),
        id: z.string().trim(),
        displayName: z.string().trim(),
        members: z.array(
          z.object({
            value: z.string(),
            // Optional per SCIM (RFC 7643 §4.2) and unused here; some IdPs (e.g. Authentik) omit it.
            display: z.string().optional()
          })
        )
      }),
      response: {
        200: ScimGroupSchema
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) => {
      const orgId = req.actor.org.id;
      return withScimMetric(ScimOperation.ReplaceGroup, orgId, () =>
        scimGroupService.replaceGroup({
          orgId,
          groupId: req.params.groupId,
          displayName: req.body.displayName,
          members: req.body.members
        })
      );
    }
  });

  server.route({
    url: "/Groups/:groupId",
    method: "PATCH",
    schema: {
      operationId: "patchScimGroup",
      params: z.object({
        groupId: z.string().trim()
      }),
      body: z.object({
        // Optional: unused here (only Operations is read), and some IdPs (e.g. Authentik) omit it.
        schemas: z.array(z.string()).optional(),
        Operations: ScimPatchOperationsSchema
      }),
      response: {
        200: ScimGroupSchema
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) => {
      const orgId = req.actor.org.id;
      return withScimMetric(ScimOperation.UpdateGroup, orgId, () =>
        scimGroupService.patchGroup({ orgId, groupId: req.params.groupId, operations: req.body.Operations })
      );
    }
  });
};
