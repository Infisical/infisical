import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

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

// The SCIM writes still on legacy transactions. The rest of /api/v1/scim is User Federation's router
// (domains/platform/user-federation/ee/router/scim-router.ts), mounted at the same prefix.
export const registerScimRouter = async (server: FastifyZodProvider) => {
  server.route({
    url: "/Users/:orgMembershipId",
    method: "DELETE",
    schema: {
      operationId: "deleteScimUser",
      params: z.object({
        orgMembershipId: z.string().trim()
      }),
      response: {
        204: z.string().length(0)
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req, res) => {
      await req.server.services.scimUserChange.deleteScimUser({
        orgMembershipId: req.params.orgMembershipId,
        orgId: req.actor.orgId
      });

      return res.status(204).send("");
    }
  });

  server.route({
    url: "/Users/:orgMembershipId",
    method: "PUT",
    schema: {
      operationId: "replaceScimUser",
      params: z.object({
        orgMembershipId: z.string().trim()
      }),
      body: z.object({
        // RFC 7644 §3.4.2: schemas can be inferred from the resource endpoint on PUT; some IdPs (e.g. Authentik) omit it.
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
        active: z.boolean()
      }),
      response: {
        200: z.object({
          schemas: z.array(z.string()),
          id: z.string().trim(),
          userName: z.string().trim(),
          name: z.object({
            familyName: z.string().trim(),
            givenName: z.string().trim()
          }),
          emails: z.array(
            z.object({
              primary: z.boolean(),
              value: z.string().email(),
              type: z.string().trim().default("work")
            })
          ),
          displayName: z.string().trim(),
          active: z.boolean()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) => {
      const primaryEmail = req.body.emails?.find((email) => email.primary)?.value;
      const user = await req.server.services.scimUserChange.replaceScimUser({
        orgMembershipId: req.params.orgMembershipId,
        orgId: req.actor.orgId,
        firstName: req.body?.name?.givenName,
        lastName: req.body?.name?.familyName,
        active: req.body?.active,
        email: primaryEmail,
        externalId: req.body.userName
      });
      return user;
    }
  });

  server.route({
    url: "/Users/:orgMembershipId",
    method: "PATCH",
    schema: {
      operationId: "patchScimUser",
      params: z.object({
        orgMembershipId: z.string().trim()
      }),
      body: z.object({
        // Optional: unused here (only Operations is read), and some IdPs (e.g. Authentik) omit it.
        schemas: z.array(z.string()).optional(),
        Operations: z.array(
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
              value: z.any().optional()
            })
          ])
        )
      }),
      response: {
        200: ScimUserSchema
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req) => {
      const user = await req.server.services.scimUserChange.updateScimUser({
        orgMembershipId: req.params.orgMembershipId,
        orgId: req.actor.orgId,
        operations: req.body.Operations
      });

      return user;
    }
  });
  server.route({
    url: "/Groups/:groupId",
    method: "DELETE",
    schema: {
      operationId: "deleteScimGroup",
      params: z.object({
        groupId: z.string().trim()
      }),
      response: {
        204: z.string().length(0)
      }
    },
    onRequest: verifyAuth([AuthMode.SCIM_TOKEN]),
    handler: async (req, res) => {
      await req.server.services.scimUserChange.deleteScimGroup({
        groupId: req.params.groupId,
        orgId: req.actor.orgId
      });

      return res.status(204).send("");
    }
  });
};
