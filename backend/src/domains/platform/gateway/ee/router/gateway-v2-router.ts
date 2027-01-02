import z from "zod";

import { GatewaysV2Schema } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { GATEWAYS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { zodBuffer } from "@app/lib/zod";
import { gatewayMetricsReportLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { GatewayTransports } from "../../ce/models/gateway-transport";
import { getRecommendedCliVersion } from "../services/helpers/cli-release-version";
import { TGatewayV2RouterDeps } from "./types";

const SanitizedGatewayV2Schema = GatewaysV2Schema.pick({
  id: true,
  identityId: true,
  relayId: true,
  name: true,
  createdAt: true,
  updatedAt: true,
  heartbeat: true,
  directAddress: true,
  directHeartbeat: true,
  heartbeatTTL: true,
  capabilities: true
}).extend({
  cliVersion: GatewaysV2Schema.shape.cliVersion.describe(GATEWAYS.RESPONSE.cliVersion),
  cliVersionReportedAt: GatewaysV2Schema.shape.cliVersionReportedAt.describe(GATEWAYS.RESPONSE.cliVersionReportedAt)
});

export const registerGatewayV2Router = async (
  server: FastifyZodProvider,
  { gatewayService, auditLogRecorderService, cliReleaseReader }: TGatewayV2RouterDeps
) => {
  server.route({
    method: "POST",
    url: "/",
    schema: {
      operationId: "registerGateway",
      body: z
        .object({
          relayName: slugSchema({ min: 1, max: 32, field: "relayName" }).optional(),
          directAddress: z.string().trim().min(3).max(255).optional(),
          name: slugSchema({ min: 1, max: 64, field: "name" })
        })
        .refine((body) => Boolean(body.relayName || body.directAddress), {
          message: "Either relayName or directAddress is required"
        }),
      response: {
        200: z.object({
          gatewayId: z.string(),
          directAddress: z.string().optional(),
          relayHost: z.string().optional(),
          pki: z.object({
            serverCertificate: z.string(),
            serverPrivateKey: z.string(),
            clientCertificateChain: z.string()
          }),
          ssh: z
            .object({
              clientCertificate: z.string(),
              clientPrivateKey: z.string(),
              serverCAPublicKey: z.string()
            })
            .optional()
        })
      }
    },
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      const registered = await gatewayService.registerGateway({
        actor: req.actor,
        relayName: req.body.relayName,
        directAddress: req.body.directAddress,
        name: req.body.name,
        tokenVersion: req.auth.authMode === AuthMode.GATEWAY_ACCESS_TOKEN ? req.auth.token.tokenVersion : undefined,
        userAgent: req.headers["user-agent"]
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_CONNECT,
          metadata: {
            gatewayId: registered.gatewayId,
            name: registered.gatewayName,
            transports: GatewayTransports.listOffered(registered),
            directAddress: registered.directAddress,
            relayName: req.body.relayName
          }
        }
      });

      return registered;
    }
  });

  // Heartbeat is expensive: the platform dials back through the relay to check the gateway is
  // really there, then writes to Postgres. Every gateway reports load every 10 seconds, which is
  // far too often for that. This one just writes a Redis key. It does not touch heartbeat, so a
  // gateway cannot look alive just by reporting load.
  server.route({
    method: "POST",
    url: "/metrics",
    config: {
      rateLimit: gatewayMetricsReportLimit
    },
    schema: {
      operationId: "gatewayMetricsReport",
      body: z.object({
        activeChannels: z.number().int().min(0).max(1_000_000).describe(GATEWAYS.METRICS_REPORT.activeChannels)
      }),
      response: {
        200: z.object({
          gatewayId: z.string().uuid().describe(GATEWAYS.METRICS_REPORT.gatewayId),
          activeChannels: z.number().int().describe(GATEWAYS.METRICS_REPORT.activeChannels)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      return gatewayService.reportMetrics({
        actor: req.actor,
        activeChannels: req.body.activeChannels
      });
    }
  });

  server.route({
    method: "POST",
    url: "/heartbeat",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "gatewayHeartbeat",
      body: z
        .object({
          capabilities: z
            .object({
              pkcs11: z.boolean().optional(),
              pkcs11MlDsa: z.boolean().optional(),
              pkcs11MlDsaContext: z.boolean().optional(),
              sessionLogMaskingBuiltInDetection: z.boolean().optional(),
              clickhouseNativeProtocol: z.boolean().optional(),
              azureBlobRecording: z.boolean().optional(),
              outputMasking: z.boolean().optional(),
              columnMasking: z.boolean().optional(),
              maxRowsReturned: z.boolean().optional(),
              pamWebAccess: z.boolean().optional(),
              certificateScan: z.boolean().optional(),
              windowsCertificateScan: z.boolean().optional(),
              adcsKerberos: z.boolean().optional(),
              kubernetesCertificateScan: z.boolean().optional(),
              iacRuns: z.boolean().optional(),
              supported_account_types: z.array(z.string().trim().max(64)).max(64).optional()
            })
            .optional()
        })
        .nullish(),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      await gatewayService.heartbeat({
        actor: req.actor,
        capabilities: req.body?.capabilities,
        userAgent: req.headers["user-agent"]
      });

      return { message: "Successfully triggered heartbeat" };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    schema: {
      operationId: "listGateways",
      response: {
        200: SanitizedGatewayV2Schema.extend({
          identity: z.object({ name: z.string(), id: z.string() }).nullable(),
          connectedResourcesCount: z.number(),
          recommendedCliVersion: z.string().nullable().describe(GATEWAYS.RESPONSE.recommendedCliVersion)
        }).array()
      }
    },
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const gateways = await gatewayService.listGateways({
        actor: req.actor
      });
      const releases = await cliReleaseReader.getCliReleases();
      const now = new Date();

      return gateways.map((gateway) => ({
        ...gateway,
        recommendedCliVersion: getRecommendedCliVersion(gateway, releases, now)
      }));
    }
  });

  server.route({
    method: "DELETE",
    url: "/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteGateway",
      params: z.object({
        id: z.string()
      }),
      response: {
        200: SanitizedGatewayV2Schema
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.JWT]),
    handler: async (req) => {
      const gateway = await gatewayService.deleteGatewayById({
        actor: req.actor,
        id: req.params.id
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GATEWAY_DELETE,
          metadata: { gatewayId: gateway.id, name: gateway.name }
        }
      });

      return gateway;
    }
  });

  server.route({
    method: "POST",
    url: "/:id/heartbeat",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "triggerGatewayHeartbeat",
      params: z.object({
        id: z.string()
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await gatewayService.triggerHeartbeat({
        actor: req.actor,
        id: req.params.id
      });

      return { message: "Successfully triggered heartbeat" };
    }
  });

  server.route({
    method: "GET",
    url: "/pam-session-key",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getGatewayPamSessionKey",
      response: {
        200: zodBuffer
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      const pamSessionKey = await gatewayService.getPamSessionKey({
        actor: req.actor
      });

      return pamSessionKey;
    }
  });

  server.route({
    method: "GET",
    url: "/:id/resources",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getGatewayConnectedResources",
      params: z.object({
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          appConnections: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              app: z.string(),
              projectId: z.string().nullish(),
              projectName: z.string().nullish()
            })
          ),
          dynamicSecrets: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              folderId: z.string(),
              projectId: z.string(),
              projectName: z.string(),
              environmentSlug: z.string()
            })
          ),
          kubernetesAuths: z.array(
            z.object({
              id: z.string(),
              identityId: z.string(),
              identityName: z.string()
            })
          ),
          pkiDiscoveryConfigs: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              projectId: z.string(),
              projectName: z.string()
            })
          ),
          pamAccounts: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              accountType: z.string(),
              folderName: z.string().nullable()
            })
          ),
          pamAccountTemplates: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              type: z.string()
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
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const resources = await gatewayService.getConnectedResources({
        actor: req.actor,
        gatewayId: req.params.id
      });

      return resources;
    }
  });
};
