import z from "zod";

import { GatewayPoolMembershipsSchema, GatewayPoolsSchema, GatewaysV2Schema } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TGatewayPoolRouterDeps } from "./types";

const SanitizedGatewayPoolSchema = GatewayPoolsSchema.pick({
  id: true,
  orgId: true,
  name: true,
  createdAt: true,
  updatedAt: true
});

const SanitizedPoolMemberSchema = GatewaysV2Schema.pick({
  id: true,
  name: true,
  relayId: true,
  heartbeat: true,
  heartbeatTTL: true,
  directAddress: true,
  directHeartbeat: true
});

export const registerGatewayPoolRouter = async (
  server: FastifyZodProvider,
  { gatewayPoolService, auditLogRecorderService }: TGatewayPoolRouterDeps
) => {
  // Create a gateway pool
  server.route({
    method: "POST",
    url: "/",
    schema: {
      operationId: "createGatewayPool",
      body: z.object({
        name: slugSchema({ min: 1, max: 32, field: "name" }).describe("Name for the gateway pool")
      }),
      response: {
        200: SanitizedGatewayPoolSchema
      }
    },
    config: { rateLimit: writeLimit },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const pool = await gatewayPoolService.createGatewayPool({
        name: req.body.name,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_POOL_CREATE,
          metadata: {
            poolId: pool.id,
            name: pool.name
          }
        }
      });

      return pool;
    }
  });

  // List gateway pools
  server.route({
    method: "GET",
    url: "/",
    schema: {
      operationId: "listGatewayPools",
      response: {
        200: z.array(
          SanitizedGatewayPoolSchema.extend({
            memberCount: z.number(),
            healthyMemberCount: z.number(),
            memberGatewayIds: z.array(z.string().uuid()),
            connectedResourcesCount: z.number()
          })
        )
      }
    },
    config: { rateLimit: readLimit },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      return gatewayPoolService.listGatewayPools(req.actor);
    }
  });

  // Get gateway pool by ID
  server.route({
    method: "GET",
    url: "/:poolId",
    schema: {
      operationId: "getGatewayPoolById",
      params: z.object({
        poolId: z.string().uuid()
      }),
      response: {
        200: SanitizedGatewayPoolSchema.extend({
          gateways: z.array(SanitizedPoolMemberSchema)
        })
      }
    },
    config: { rateLimit: readLimit },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      return gatewayPoolService.getGatewayPoolById({
        poolId: req.params.poolId,
        actor: req.actor
      });
    }
  });

  // Update gateway pool
  server.route({
    method: "PATCH",
    url: "/:poolId",
    schema: {
      operationId: "updateGatewayPool",
      params: z.object({
        poolId: z.string().uuid()
      }),
      body: z.object({
        name: slugSchema({ min: 1, max: 32, field: "name" }).optional().describe("New name for the pool")
      }),
      response: {
        200: SanitizedGatewayPoolSchema
      }
    },
    config: { rateLimit: writeLimit },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const pool = await gatewayPoolService.updateGatewayPool({
        poolId: req.params.poolId,
        name: req.body.name,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_POOL_UPDATE,
          metadata: {
            poolId: pool.id,
            name: pool.name
          }
        }
      });

      return pool;
    }
  });

  // Delete gateway pool
  server.route({
    method: "DELETE",
    url: "/:poolId",
    schema: {
      operationId: "deleteGatewayPool",
      params: z.object({
        poolId: z.string().uuid()
      }),
      response: {
        200: SanitizedGatewayPoolSchema
      }
    },
    config: { rateLimit: writeLimit },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const pool = await gatewayPoolService.deleteGatewayPool({
        poolId: req.params.poolId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_POOL_DELETE,
          metadata: {
            poolId: pool.id,
            name: pool.name
          }
        }
      });

      return pool;
    }
  });

  // Add gateway to pool
  server.route({
    method: "POST",
    url: "/:poolId/memberships",
    schema: {
      operationId: "addGatewayToPool",
      params: z.object({
        poolId: z.string().uuid()
      }),
      body: z.object({
        gatewayId: z.string().uuid().describe("ID of the gateway to add to the pool")
      }),
      response: {
        200: GatewayPoolMembershipsSchema.pick({
          id: true,
          gatewayPoolId: true,
          gatewayId: true,
          createdAt: true
        })
      }
    },
    config: { rateLimit: writeLimit },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { membership, poolName, gatewayName } = await gatewayPoolService.addGatewayToPool({
        poolId: req.params.poolId,
        gatewayId: req.body.gatewayId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_POOL_ADD_MEMBER,
          metadata: {
            poolId: req.params.poolId,
            poolName,
            gatewayId: req.body.gatewayId,
            gatewayName
          }
        }
      });

      return membership;
    }
  });

  // Remove gateway from pool
  server.route({
    method: "DELETE",
    url: "/:poolId/memberships/:gatewayId",
    schema: {
      operationId: "removeGatewayFromPool",
      params: z.object({
        poolId: z.string().uuid(),
        gatewayId: z.string().uuid()
      }),
      response: {
        200: GatewayPoolMembershipsSchema.pick({
          id: true,
          gatewayPoolId: true,
          gatewayId: true,
          createdAt: true
        })
      }
    },
    config: { rateLimit: writeLimit },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { membership, poolName, gatewayName } = await gatewayPoolService.removeGatewayFromPool({
        poolId: req.params.poolId,
        gatewayId: req.params.gatewayId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_POOL_REMOVE_MEMBER,
          metadata: {
            poolId: req.params.poolId,
            poolName,
            gatewayId: req.params.gatewayId,
            gatewayName
          }
        }
      });

      return membership;
    }
  });

  // Get connected resources for a pool
  server.route({
    method: "GET",
    url: "/:poolId/resources",
    schema: {
      operationId: "getGatewayPoolConnectedResources",
      params: z.object({
        poolId: z.string().uuid()
      }),
      response: {
        200: z.object({
          kubernetesAuths: z.array(
            z.object({
              id: z.string(),
              identityId: z.string(),
              identityName: z.string().nullable()
            })
          ),
          pkiDiscoveryConfigs: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              projectId: z.string(),
              projectName: z.string().nullable()
            })
          ),
          appConnections: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              app: z.string(),
              projectId: z.string().nullish(),
              projectName: z.string().nullable()
            })
          ),
          dynamicSecrets: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              type: z.string(),
              folderId: z.string(),
              projectId: z.string(),
              projectName: z.string(),
              environmentSlug: z.string()
            })
          ),
          iacProjects: z.array(
            z.object({
              id: z.string(),
              name: z.string()
            })
          )
        })
      }
    },
    config: { rateLimit: readLimit },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      return gatewayPoolService.getConnectedResources({
        poolId: req.params.poolId,
        actor: req.actor
      });
    }
  });
};
