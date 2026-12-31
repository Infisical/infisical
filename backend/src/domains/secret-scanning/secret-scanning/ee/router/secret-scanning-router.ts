import { FastifyRequest } from "fastify";
import { z } from "zod";

import { SecretScanningConfigsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags } from "@app/lib/api-docs/tags";
import { AuthMode } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { Finding } from "../models/finding";
import { BitbucketDataSourceListItemSchema } from "../models/providers/bitbucket/bitbucket-secret-scanning-schemas";
import { GitHubDataSourceListItemSchema } from "../models/providers/github/github-secret-scanning-schemas";
import { GitLabDataSourceListItemSchema } from "../models/providers/gitlab/gitlab-secret-scanning-schemas";
import {
  SecretScanningConfigs,
  SecretScanningDataSources,
  SecretScanningFindings
} from "../models/secret-scanning-api-docs";
import {
  SecretScanningFindingOrderBy,
  SecretScanningFindingStatus,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import { listSecretScanningDataSourceOptions } from "../models/secret-scanning-list-options";
import { SecretScanningFindingLocationSchema } from "../models/secret-scanning-schemas";
import type { TSecretScanningFinding, TSecretScanningFindingLocation } from "../models/secret-scanning-types";
import { SecretScanningDataSourceSchema, SecretScanningFindingSchema } from "../models/secret-scanning-union-schemas";
import type { TUpdatedFinding } from "../services/findings/service";
import type { TSecretScanningRouterServices } from "./types";

const SecretScanningDataSourceOptionsSchema = z.discriminatedUnion("type", [
  GitHubDataSourceListItemSchema,
  BitbucketDataSourceListItemSchema,
  GitLabDataSourceListItemSchema
]);

// Mounted in a scope that has injectSecretScanningProjectId, which sets `req.internalSecretScanningProjectId`.
export const registerSecretScanningRouter = async (
  server: FastifyZodProvider,
  {
    dataSourcesService,
    findingsService,
    scanConfigService,
    auditLogRecorderService,
    telemetry
  }: TSecretScanningRouterServices
) => {
  const sendFindingClosedTelemetry = (
    req: FastifyRequest,
    { finding: { status }, previousStatus }: Pick<TUpdatedFinding, "finding" | "previousStatus">
  ) => {
    if (!Finding.isClosedBy({ previousStatus, status })) return;

    telemetry.record(req, {
      event: PostHogEventTypes.SecretScanningFindingClosed,
      organizationId: req.actor.orgId,
      properties: { status }
    });
  };

  server.route({
    method: "GET",
    url: "/data-sources/options",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listSecretScanningDataSourceOptions",
      tags: [ApiDocsTags.SecretScanning],
      description: "List the available Secret Scanning Data Source Options.",
      response: {
        200: z.object({
          dataSourceOptions: SecretScanningDataSourceOptionsSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: () => ({ dataSourceOptions: listSecretScanningDataSourceOptions() })
  });

  server.route({
    method: "GET",
    url: "/data-sources",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listSecretScanningDataSources",
      tags: [ApiDocsTags.SecretScanning],
      description: "List all the Secret Scanning Data Sources for the specified project.",
      querystring: z.object({
        projectId: z
          .string()
          .trim()
          .min(1, "Project ID required")
          .optional()
          .describe(SecretScanningDataSources.LIST().projectId)
      }),
      response: {
        200: z.object({ dataSources: SecretScanningDataSourceSchema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { actor } = req;
      const projectId = req.internalSecretScanningProjectId;

      const dataSources = await dataSourcesService.listDataSources({ projectId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_LIST,
          metadata: {
            dataSourceIds: dataSources.map((dataSource) => dataSource.id),
            count: dataSources.length
          }
        }
      });

      return { dataSources };
    }
  });

  server.route({
    method: "GET",
    url: "/findings",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listSecretScanningFindings",
      tags: [ApiDocsTags.SecretScanning],
      description: "List all the Secret Scanning Findings for the specified project.",
      querystring: z.object({
        projectId: z
          .string()
          .trim()
          .min(1, "Project ID required")
          .optional()
          .describe(SecretScanningFindings.LIST.projectId),
        status: z.nativeEnum(SecretScanningFindingStatus).optional().describe(SecretScanningFindings.LIST.status),
        dataSourceId: z.string().trim().uuid().optional().describe(SecretScanningFindings.LIST.dataSourceId),
        resourceId: z.string().trim().uuid().optional().describe(SecretScanningFindings.LIST.resourceId),
        scanId: z.string().trim().uuid().optional().describe(SecretScanningFindings.LIST.scanId),
        orderBy: z
          .nativeEnum(SecretScanningFindingOrderBy)
          .default(SecretScanningFindingOrderBy.LastDetectedAt)
          .describe(SecretScanningFindings.LIST.orderBy),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .default(OrderByDirection.DESC)
          .describe(SecretScanningFindings.LIST.orderDirection),
        offset: z.coerce.number().int().min(0).default(0).describe(SecretScanningFindings.LIST.offset),
        limit: z.coerce.number().int().min(1).max(100).default(100).describe(SecretScanningFindings.LIST.limit)
      }),
      response: {
        200: z.object({ findings: SecretScanningFindingSchema.array(), totalCount: z.number() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { actor } = req;
      const projectId = req.internalSecretScanningProjectId;
      const { status, dataSourceId, resourceId, scanId, orderBy, orderDirection, offset, limit } = req.query;

      const { findings, totalCount } = await findingsService.listFindings({
        projectId,
        filter: { status, dataSourceId, resourceId, scanId, orderBy, orderDirection, offset, limit },
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_FINDING_LIST,
          metadata: {
            findingIds: findings.map((finding) => finding.id),
            count: findings.length
          }
        }
      });

      return { findings: findings as TSecretScanningFinding[], totalCount };
    }
  });

  server.route({
    method: "GET",
    url: "/findings/:findingId/locations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listSecretScanningFindingLocations",
      tags: [ApiDocsTags.SecretScanning],
      description: "List the places the specified Secret Scanning Finding's secret was found.",
      params: z.object({
        findingId: z.string().trim().uuid().describe(SecretScanningFindings.LIST_LOCATIONS.findingId)
      }),
      querystring: z.object({
        resourceId: z.string().trim().uuid().optional().describe(SecretScanningFindings.LIST_LOCATIONS.resourceId),
        offset: z.coerce.number().int().min(0).default(0).describe(SecretScanningFindings.LIST_LOCATIONS.offset),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(100)
          .default(100)
          .describe(SecretScanningFindings.LIST_LOCATIONS.limit)
      }),
      response: {
        200: z.object({ locations: SecretScanningFindingLocationSchema.array(), totalCount: z.number() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { findingId },
        query: { resourceId, offset, limit },
        actor
      } = req;

      const { locations, totalCount, finding } = await findingsService.listFindingLocations({
        findingId,
        resourceId,
        offset,
        limit,
        actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: finding.projectId,
        event: {
          type: EventType.SECRET_SCANNING_FINDING_LOCATION_LIST,
          metadata: {
            findingId,
            findingRule: finding.rule,
            resourceId: finding.resourceId,
            resourceName: finding.resourceName,
            resources: finding.resources
              .filter((resource) => !resourceId || resource.id === resourceId)
              .map(({ id, name }) => ({ id, name })),
            count: locations.length
          }
        }
      });

      return { locations: locations as TSecretScanningFindingLocation[], totalCount };
    }
  });

  server.route({
    method: "PATCH",
    url: "/findings/:findingId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "updateSecretScanningFinding",
      tags: [ApiDocsTags.SecretScanning],
      description: "Update the specified Secret Scanning Finding.",
      params: z.object({
        findingId: z.string().trim().min(1, "Finding ID required").describe(SecretScanningFindings.UPDATE.findingId)
      }),
      body: z.object({
        status: z.nativeEnum(SecretScanningFindingStatus).optional().describe(SecretScanningFindings.UPDATE.status),
        triageComment: z.string().trim().max(1024).nullish().describe(SecretScanningFindings.UPDATE.triageComment)
      }),
      response: {
        200: z.object({ finding: SecretScanningFindingSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { findingId },
        body,
        actor
      } = req;

      const { finding, projectId, previousStatus } = await findingsService.updateFinding({ findingId, ...body, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_FINDING_UPDATE,
          metadata: {
            findingId,
            findingRule: finding.rule,
            resourceId: finding.resourceId,
            resourceName: finding.resourceName,
            resources: finding.resources.map(({ id, name }) => ({ id, name })),
            ...body
          }
        }
      });

      sendFindingClosedTelemetry(req, { finding, previousStatus });

      return { finding: finding as TSecretScanningFinding };
    }
  });

  server.route({
    method: "PATCH",
    url: "/findings",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "updateSecretScanningFindingsBatch",
      tags: [ApiDocsTags.SecretScanning],
      description: "Update one or more Secret Scanning Findings in a batch.",
      body: z
        .object({
          findingId: z.string().trim().min(1, "Finding ID required").describe(SecretScanningFindings.UPDATE.findingId),
          status: z.nativeEnum(SecretScanningFindingStatus).optional().describe(SecretScanningFindings.UPDATE.status),
          triageComment: z.string().trim().max(1024).nullish().describe(SecretScanningFindings.UPDATE.triageComment)
        })
        .array()
        .max(500),
      response: {
        200: z.object({ findings: SecretScanningFindingSchema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { body, actor } = req;

      const updatedFindingPromises = body.map(async (findingUpdatePayload) => {
        const { finding, projectId, previousStatus } = await findingsService.updateFinding({
          ...findingUpdatePayload,
          actor
        });

        await auditLogRecorderService.record(req.actor, {
          projectId,
          event: {
            type: EventType.SECRET_SCANNING_FINDING_UPDATE,
            metadata: {
              ...findingUpdatePayload,
              findingRule: finding.rule,
              resourceId: finding.resourceId,
              resourceName: finding.resourceName,
              resources: finding.resources.map(({ id, name }) => ({ id, name }))
            }
          }
        });

        sendFindingClosedTelemetry(req, { finding, previousStatus });

        return finding;
      });

      const findings = await Promise.all(updatedFindingPromises);

      return { findings: findings as TSecretScanningFinding[] };
    }
  });

  server.route({
    method: "GET",
    url: "/configs",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "getSecretScanningConfig",
      tags: [ApiDocsTags.SecretScanning],
      description: "Get the Secret Scanning Config for the specified project.",
      querystring: z.object({
        projectId: z
          .string()
          .trim()
          .min(1, "Project ID required")
          .optional()
          .describe(SecretScanningConfigs.GET_BY_PROJECT_ID.projectId)
      }),
      response: {
        200: z.object({
          config: z.object({ content: z.string().nullish(), projectId: z.string(), updatedAt: z.date().nullish() })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { actor } = req;
      const projectId = req.internalSecretScanningProjectId;

      const config = await scanConfigService.getConfig({ projectId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_CONFIG_GET
        }
      });

      return { config };
    }
  });

  server.route({
    method: "PATCH",
    url: "/configs",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "updateSecretScanningConfig",
      tags: [ApiDocsTags.SecretScanning],
      description: "Update the specified Secret Scanning Configuration.",
      querystring: z.object({
        projectId: z
          .string()
          .trim()
          .min(1, "Project ID required")
          .optional()
          .describe(SecretScanningConfigs.UPDATE.projectId)
      }),
      body: z.object({
        content: z.string().nullable().describe(SecretScanningConfigs.UPDATE.content)
      }),
      response: {
        200: z.object({ config: SecretScanningConfigsSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { body, actor } = req;
      const projectId = req.internalSecretScanningProjectId;

      const config = await scanConfigService.saveConfig({ projectId, ...body, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_CONFIG_UPDATE,
          metadata: body
        }
      });

      return { config };
    }
  });

  // not exposed, for UI only
  server.route({
    method: "GET",
    url: "/data-sources-dashboard",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listSecretScanningDataSourcesDashboard",
      querystring: z.object({
        projectId: z.string().trim().min(1, "Project ID required")
      }),
      response: {
        200: z.object({
          dataSources: z
            .intersection(
              SecretScanningDataSourceSchema,
              z.object({
                lastScannedAt: z.date().nullish(),
                lastScanStatus: z.nativeEnum(SecretScanningScanStatus).nullish(),
                lastScanStatusMessage: z.string().nullish(),
                unresolvedFindings: z.number().nullish(),
                resourceCount: z.number()
              })
            )
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        query: { projectId },
        actor
      } = req;

      const dataSources = await dataSourcesService.listDataSourcesWithDetails({ projectId, actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_LIST,
          metadata: {
            dataSourceIds: dataSources.map((dataSource) => dataSource.id),
            count: dataSources.length
          }
        }
      });

      return { dataSources };
    }
  });

  server.route({
    method: "GET",
    url: "/unresolved-findings-count",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getSecretScanningUnresolvedFindingsCount",
      tags: [ApiDocsTags.SecretScanning],
      querystring: z.object({
        projectId: z
          .string()
          .trim()
          .min(1, "Project ID required")
          .optional()
          .describe(SecretScanningFindings.LIST.projectId)
      }),
      response: {
        200: z.object({ unresolvedFindings: z.number() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { actor } = req;
      const projectId = req.internalSecretScanningProjectId;

      const unresolvedFindings = await findingsService.countUnresolvedFindings({ projectId, actor });

      return { unresolvedFindings };
    }
  });
};
