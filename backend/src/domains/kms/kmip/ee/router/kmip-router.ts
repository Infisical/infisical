import { z } from "zod";

import { KmipClientsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { csrSchema } from "@app/services/certificate-common/certificate-constants";

import { KmipPermission } from "../models/kmip-client";
import { KmipClientOrderBy } from "../services/dependencies";
import { kmipCertificateTtlField, kmipKeyAlgorithmField } from "./schemas";
import { TKmipClientRouterDeps } from "./types";

const KmipClientResponseSchema = KmipClientsSchema.pick({
  projectId: true,
  name: true,
  id: true,
  description: true,
  permissions: true
});

export const registerKmipRouter = async (
  server: FastifyZodProvider,
  { kmipClientService, auditLogRecorderService, telemetry }: TKmipClientRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/clients",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createKmipClient",
      body: z.object({
        projectId: z.string(),
        name: z.string().trim().min(1),
        description: z.string().optional(),
        permissions: z.nativeEnum(KmipPermission).array()
      }),
      response: {
        200: KmipClientResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const kmipClient = await kmipClientService.create({
        actor: req.actor,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: kmipClient.projectId,
        event: {
          type: EventType.CREATE_KMIP_CLIENT,
          metadata: {
            id: kmipClient.id,
            name: kmipClient.name,
            permissions: (kmipClient.permissions ?? []) as KmipPermission[]
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.KmipClientCreated,
        organizationId: req.actor.orgId,
        properties: { clientId: kmipClient.id, projectId: kmipClient.projectId }
      });

      return kmipClient;
    }
  });

  server.route({
    method: "PATCH",
    url: "/clients/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateKmipClient",
      params: z.object({
        id: z.string()
      }),
      body: z.object({
        name: z.string().trim().min(1),
        description: z.string().optional(),
        permissions: z.nativeEnum(KmipPermission).array()
      }),
      response: {
        200: KmipClientResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const kmipClient = await kmipClientService.update({
        actor: req.actor,
        ...req.params,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: kmipClient.projectId,
        event: {
          type: EventType.UPDATE_KMIP_CLIENT,
          metadata: {
            id: kmipClient.id,
            name: kmipClient.name,
            permissions: (kmipClient.permissions ?? []) as KmipPermission[]
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.KmipClientUpdated,
        organizationId: req.actor.orgId,
        properties: { clientId: kmipClient.id, projectId: kmipClient.projectId }
      });

      return kmipClient;
    }
  });

  server.route({
    method: "DELETE",
    url: "/clients/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteKmipClient",
      params: z.object({
        id: z.string()
      }),
      response: {
        200: KmipClientResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const kmipClient = await kmipClientService.delete({
        actor: req.actor,
        ...req.params
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: kmipClient.projectId,
        event: {
          type: EventType.DELETE_KMIP_CLIENT,
          metadata: {
            id: kmipClient.id
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.KmipClientDeleted,
        organizationId: req.actor.orgId,
        properties: { clientId: kmipClient.id, projectId: kmipClient.projectId }
      });

      return kmipClient;
    }
  });

  server.route({
    method: "GET",
    url: "/clients/:id",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getKmipClient",
      params: z.object({
        id: z.string()
      }),
      response: {
        200: KmipClientResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const kmipClient = await kmipClientService.get({
        actor: req.actor,
        ...req.params
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: kmipClient.projectId,
        event: {
          type: EventType.GET_KMIP_CLIENT,
          metadata: {
            id: kmipClient.id
          }
        }
      });

      return kmipClient;
    }
  });

  server.route({
    method: "GET",
    url: "/clients",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listKmipClients",
      description: "List KMIP clients",
      querystring: z.object({
        projectId: z.string(),
        offset: z.coerce.number().min(0).optional().default(0),
        limit: z.coerce.number().min(1).max(100).optional().default(100),
        orderBy: z.nativeEnum(KmipClientOrderBy).optional().default(KmipClientOrderBy.Name),
        orderDirection: z.nativeEnum(OrderByDirection).optional().default(OrderByDirection.ASC),
        search: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          kmipClients: KmipClientResponseSchema.array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { kmipClients, totalCount } = await kmipClientService.list({
        actor: req.actor,
        ...req.query
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: req.query.projectId,
        event: {
          type: EventType.GET_KMIP_CLIENTS,
          metadata: {
            ids: kmipClients.map((kmipClient) => kmipClient.id)
          }
        }
      });

      return { kmipClients, totalCount };
    }
  });

  server.route({
    method: "POST",
    url: "/clients/:id/certificates",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createKmipClientCertificate",
      params: z.object({
        id: z.string()
      }),
      body: z
        .object({
          keyAlgorithm: kmipKeyAlgorithmField.optional(),
          ttl: kmipCertificateTtlField,
          csr: csrSchema.optional()
        })
        .refine((data) => data.csr || data.keyAlgorithm, {
          message: "Either csr or keyAlgorithm must be provided"
        }),
      response: {
        200: z.object({
          serialNumber: z.string(),
          certificateChain: z.string(),
          certificate: z.string(),
          privateKey: z.string().optional()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const certificate = await kmipClientService.issueCertificate({
        actor: req.actor,
        clientId: req.params.id,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: certificate.projectId,
        event: {
          type: EventType.CREATE_KMIP_CLIENT_CERTIFICATE,
          metadata: {
            clientId: req.params.id,
            serialNumber: certificate.serialNumber,
            ttl: req.body.ttl,
            keyAlgorithm: req.body.keyAlgorithm,
            isFromCsr: Boolean(req.body.csr)
          }
        }
      });

      return certificate;
    }
  });
};
