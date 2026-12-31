import { FastifyRequest } from "fastify";
import { z } from "zod";

import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags } from "@app/lib/api-docs/tags";
import { AuthMode } from "@app/lib/auth/actor-types";
import { startsWithVowel } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { OrderByDirection } from "@app/lib/types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { SecretScanningDataSources } from "../models/secret-scanning-api-docs";
import {
  SecretScanningDataSource,
  SecretScanningResourceOrderBy,
  SecretScanningScanStatus
} from "../models/secret-scanning-enums";
import { SECRET_SCANNING_DATA_SOURCE_NAME_MAP } from "../models/secret-scanning-maps";
import { SecretScanningResourceSchema, SecretScanningScanSchema } from "../models/secret-scanning-schemas";
import type { TSecretScanningDataSourceConfig } from "../models/secret-scanning-types";
import type { TNewDataSourceAlert } from "../services/data-sources/service";
import type { TSecretScanningRouterServices } from "./types";

type TScanOptionsBody = {
  isAutoScanEnabled?: boolean;
  isHistoricalScanEnabled?: boolean;
  isScanNewCommitsEnabled?: boolean;
  isDiscoveryEnabled?: boolean;
};

type TCreateDataSourceSchema = z.ZodType<
  TScanOptionsBody & {
    name: string;
    projectId?: string;
    connectionId?: string;
    config: TSecretScanningDataSourceConfig;
    description?: string | null;
    alerts?: TNewDataSourceAlert[];
  },
  z.ZodTypeDef,
  unknown
>;

type TUpdateDataSourceSchema = z.ZodType<
  TScanOptionsBody & {
    name?: string;
    config?: TSecretScanningDataSourceConfig;
    description?: string | null;
  },
  z.ZodTypeDef,
  unknown
>;

export const registerDataSourceEndpoints = ({
  server,
  services: { dataSourcesService, resourcesService, scansService, auditLogRecorderService, telemetry },
  type,
  createSchema,
  updateSchema,
  responseSchema
}: {
  type: SecretScanningDataSource;
  server: FastifyZodProvider;
  services: TSecretScanningRouterServices;
  createSchema: TCreateDataSourceSchema;
  updateSchema: TUpdateDataSourceSchema;
  responseSchema: z.ZodTypeAny;
}) => {
  const sourceType = SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type];
  const sourceTypeId = sourceType.replace(/\s+/g, "");

  const sendResourcesAddedTelemetry = (
    req: FastifyRequest,
    resourceCount: number,
    source: "manual" | "all" | "discovery"
  ) => {
    if (!resourceCount) return;

    telemetry.record(req, {
      event: PostHogEventTypes.SecretScanningResourcesAdded,
      organizationId: req.actor.orgId,
      properties: { type, resourceCount, source }
    });
  };

  // Discovery only picks up resources that push after it is turned on, so it starts from everything already
  // accessible. Best effort: the data source is saved either way, and the rest can be added from its resources tab.
  const addAllAccessibleResources = async (req: FastifyRequest, dataSource: { id: string; projectId: string }) => {
    try {
      const { resources, dataSourceName } = await resourcesService.addAllResources({
        type,
        dataSourceId: dataSource.id,
        actor: req.actor
      });

      if (!resources.length) return;

      sendResourcesAddedTelemetry(req, resources.length, "discovery");

      await auditLogRecorderService.record(req.actor, {
        projectId: dataSource.projectId,
        event: {
          type: EventType.SECRET_SCANNING_RESOURCE_ADD,
          metadata: {
            type,
            dataSourceId: dataSource.id,
            dataSourceName,
            resources: resources.map((resource) => ({ resourceId: resource.id, resourceName: resource.name }))
          }
        }
      });
    } catch (error) {
      logger.error(
        error,
        `secretScanningV2: Failed to add accessible resources after enabling discovery [dataSourceId=${dataSource.id}] [projectId=${dataSource.projectId}]`
      );
    }
  };

  server.route({
    method: "GET",
    url: `/`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: `list${sourceTypeId}DataSources`,
      tags: [ApiDocsTags.SecretScanning],
      description: `List the ${sourceType} Data Sources for the specified project.`,
      querystring: z.object({
        projectId: z
          .string()
          .trim()
          .min(1, "Project ID required")
          .optional()
          .describe(SecretScanningDataSources.LIST(type).projectId)
      }),
      response: {
        200: z.object({ dataSources: responseSchema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = req.internalSecretScanningProjectId;

      const dataSources = await dataSourcesService.listDataSources({ projectId, type, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_LIST,
          metadata: {
            type,
            count: dataSources.length,
            dataSourceIds: dataSources.map((source) => source.id)
          }
        }
      });

      return { dataSources };
    }
  });

  server.route({
    method: "GET",
    url: "/:dataSourceId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: `get${sourceTypeId}DataSource`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Get the specified ${sourceType} Data Source by ID.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.GET_BY_ID(type).dataSourceId)
      }),
      response: {
        200: z.object({ dataSource: responseSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const dataSource = await dataSourcesService.getDataSourceById({ dataSourceId, type, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        projectId: dataSource.projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_GET,
          metadata: {
            dataSourceId,
            type
          }
        }
      });

      return { dataSource };
    }
  });

  server.route({
    method: "GET",
    url: "/data-source-name/:sourceName",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: `get${sourceTypeId}DataSourceByName`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Get the specified ${sourceType} Data Source by name and project ID.`,
      params: z.object({
        sourceName: z
          .string()
          .trim()
          .min(1, "Data Source name required")
          .describe(SecretScanningDataSources.GET_BY_NAME(type).sourceName)
      }),
      querystring: z.object({
        projectId: z
          .string()
          .trim()
          .min(1, "Project ID required")
          .optional()
          .describe(SecretScanningDataSources.GET_BY_NAME(type).projectId)
      }),
      response: {
        200: z.object({ dataSource: responseSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { sourceName } = req.params;
      const projectId = req.internalSecretScanningProjectId;

      const dataSource = await dataSourcesService.getDataSourceByName({
        name: sourceName,
        projectId,
        type,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_GET,
          metadata: {
            dataSourceId: dataSource.id,
            type
          }
        }
      });

      return { dataSource };
    }
  });

  server.route({
    method: "POST",
    url: "/",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: `create${sourceTypeId}DataSource`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Create ${
        startsWithVowel(sourceType) ? "an" : "a"
      } ${sourceType} Data Source for the specified project.`,
      body: createSchema,
      response: {
        200: z.object({ dataSource: responseSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = req.internalSecretScanningProjectId;
      const dataSource = await dataSourcesService.createDataSource({ ...req.body, projectId, type, actor: req.actor });

      // Channel configs can hold webhook URLs and secrets, so the log records only where each alert is sent.
      const { alerts, ...body } = req.body;
      await auditLogRecorderService.record(req.actor, {
        projectId: dataSource.projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_CREATE,
          metadata: {
            dataSourceId: dataSource.id,
            type,
            ...body,
            ...(alerts && {
              alerts: alerts.map((alert) => ({
                eventType: alert.eventType,
                channelTypes: alert.channels.map((channel) => channel.channelType)
              }))
            })
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.SecretScanningDataSourceCreated,
        organizationId: req.actor.orgId,
        properties: {
          dataSourceId: dataSource.id,
          projectId: dataSource.projectId,
          type
        }
      });

      if (dataSource.isDiscoveryEnabled) await addAllAccessibleResources(req, dataSource);

      return { dataSource };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:dataSourceId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: `update${sourceTypeId}DataSource`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Update the specified ${sourceType} Data Source.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.UPDATE(type).dataSourceId)
      }),
      body: updateSchema,
      response: {
        200: z.object({ dataSource: responseSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const { dataSource, isDiscoveryNewlyEnabled } = await dataSourcesService.updateDataSource({
        ...req.body,
        dataSourceId,
        type,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: dataSource.projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_UPDATE,
          metadata: {
            dataSourceId,
            type,
            ...req.body
          }
        }
      });

      if (isDiscoveryNewlyEnabled) await addAllAccessibleResources(req, dataSource);

      return { dataSource };
    }
  });

  server.route({
    method: "DELETE",
    url: `/:dataSourceId`,
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: `delete${sourceTypeId}DataSource`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Delete the specified ${sourceType} Data Source.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.DELETE(type).dataSourceId)
      }),
      response: {
        200: z.object({ dataSource: responseSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const dataSource = await dataSourcesService.deleteDataSource({ type, dataSourceId, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        projectId: dataSource.projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_DELETE,
          metadata: {
            type,
            dataSourceId
          }
        }
      });

      return { dataSource };
    }
  });

  server.route({
    method: "POST",
    url: `/:dataSourceId/scan`,
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: `trigger${sourceTypeId}DataSourceScan`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Trigger a scan for the specified ${sourceType} Data Source.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.SCAN(type).dataSourceId)
      }),
      response: {
        200: z.object({ dataSource: responseSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const dataSource = await scansService.triggerScan({ type, dataSourceId, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        projectId: dataSource.projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_TRIGGER_SCAN,
          metadata: {
            type,
            dataSourceId
          }
        }
      });

      return { dataSource };
    }
  });

  server.route({
    method: "POST",
    url: `/:dataSourceId/resources/:resourceId/scan`,
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: `trigger${sourceTypeId}DataSourceResourceScan`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Trigger a scan for the specified ${sourceType} Data Source resource.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.SCAN(type).dataSourceId),
        resourceId: z.string().uuid().describe(SecretScanningDataSources.SCAN(type).resourceId)
      }),
      response: {
        200: z.object({ dataSource: responseSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { dataSourceId, resourceId } = req.params;

      const dataSource = await scansService.triggerScan({ type, dataSourceId, resourceId, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        projectId: dataSource.projectId,
        event: {
          type: EventType.SECRET_SCANNING_DATA_SOURCE_TRIGGER_SCAN,
          metadata: {
            type,
            dataSourceId,
            resourceId
          }
        }
      });

      return { dataSource };
    }
  });

  server.route({
    method: "GET",
    url: "/:dataSourceId/resources",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: `list${sourceTypeId}DataSourceResources`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Get the resources associated with the specified ${sourceType} Data Source by ID.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.LIST_RESOURCES(type).dataSourceId)
      }),
      response: {
        200: z.object({ resources: SecretScanningResourceSchema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const { resources, projectId } = await resourcesService.listResources({ dataSourceId, type, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_RESOURCE_LIST,
          metadata: {
            dataSourceId,
            type,
            resourceIds: resources.map((resource) => resource.id),
            count: resources.length
          }
        }
      });

      return { resources };
    }
  });

  server.route({
    method: "POST",
    url: "/:dataSourceId/resources",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: `add${sourceTypeId}DataSourceResource`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Add a resource to the specified ${sourceType} Data Source so it is scanned.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.ADD_RESOURCE(type).dataSourceId)
      }),
      body: z.object({
        resourceName: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe(SecretScanningDataSources.ADD_RESOURCE(type).resourceName)
      }),
      response: {
        200: z.object({ resources: SecretScanningResourceSchema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const { resources, projectId, dataSourceName } = await resourcesService.addResource({
        type,
        dataSourceId,
        resourceName: req.body.resourceName,
        actor: req.actor
      });

      sendResourcesAddedTelemetry(req, resources.length, "manual");

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_RESOURCE_ADD,
          metadata: {
            type,
            dataSourceId,
            dataSourceName,
            resources: resources.map((resource) => ({ resourceId: resource.id, resourceName: resource.name }))
          }
        }
      });

      return { resources };
    }
  });

  // not exposed, for UI only. An action rather than a create: the resources come from the provider, not the request.
  server.route({
    method: "POST",
    url: "/:dataSourceId/resources/all",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: `addAll${sourceTypeId}DataSourceResources`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Add every resource the App Connection can access to the specified ${sourceType} Data Source.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.ADD_RESOURCE(type).dataSourceId)
      }),
      response: {
        200: z.object({ resources: SecretScanningResourceSchema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const { resources, projectId, dataSourceName } = await resourcesService.addAllResources({
        type,
        dataSourceId,
        actor: req.actor
      });

      sendResourcesAddedTelemetry(req, resources.length, "all");

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_RESOURCE_ADD,
          metadata: {
            type,
            dataSourceId,
            dataSourceName,
            resources: resources.map((resource) => ({ resourceId: resource.id, resourceName: resource.name }))
          }
        }
      });

      return { resources };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:dataSourceId/resources/:resourceId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: `remove${sourceTypeId}DataSourceResource`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Remove a resource from the specified ${sourceType} Data Source, deleting its scans and the places its findings were found. A finding found only there is deleted too.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.REMOVE_RESOURCE(type).dataSourceId),
        resourceId: z.string().uuid().describe(SecretScanningDataSources.REMOVE_RESOURCE(type).resourceId)
      }),
      response: {
        200: z.object({ resource: SecretScanningResourceSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { dataSourceId, resourceId } = req.params;

      const { resource, projectId, dataSourceName } = await resourcesService.removeResource({
        type,
        dataSourceId,
        resourceId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_RESOURCE_REMOVE,
          metadata: {
            type,
            dataSourceId,
            dataSourceName,
            resourceId: resource.id,
            resourceName: resource.name
          }
        }
      });

      return { resource };
    }
  });

  server.route({
    method: "GET",
    url: "/:dataSourceId/scans",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: `list${sourceTypeId}DataSourceScans`,
      tags: [ApiDocsTags.SecretScanning],
      description: `Get the scans associated with the specified ${sourceType} Data Source by ID.`,
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.LIST_SCANS(type).dataSourceId)
      }),
      response: {
        200: z.object({ scans: SecretScanningScanSchema.array() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const { scans, projectId } = await scansService.listScans({ dataSourceId, type, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_SCAN_LIST,
          metadata: {
            dataSourceId,
            type,
            count: scans.length
          }
        }
      });

      return { scans };
    }
  });

  // not exposed, for UI only
  server.route({
    method: "GET",
    url: "/:dataSourceId/resources-dashboard",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: `list${sourceTypeId}DataSourceResourcesDashboard`,
      tags: [ApiDocsTags.SecretScanning],
      params: z.object({
        dataSourceId: z.string().uuid().describe(SecretScanningDataSources.LIST_RESOURCES(type).dataSourceId)
      }),
      querystring: z.object({
        search: z.string().trim().max(255).optional().describe(SecretScanningDataSources.LIST_RESOURCES(type).search),
        orderBy: z
          .nativeEnum(SecretScanningResourceOrderBy)
          .default(SecretScanningResourceOrderBy.Name)
          .describe(SecretScanningDataSources.LIST_RESOURCES(type).orderBy),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .default(OrderByDirection.ASC)
          .describe(SecretScanningDataSources.LIST_RESOURCES(type).orderDirection),
        offset: z.coerce
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(SecretScanningDataSources.LIST_RESOURCES(type).offset),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(100)
          .default(100)
          .describe(SecretScanningDataSources.LIST_RESOURCES(type).limit)
      }),
      response: {
        200: z.object({
          resources: SecretScanningResourceSchema.extend({
            lastScannedAt: z.date().nullish(),
            lastScanStatus: z.nativeEnum(SecretScanningScanStatus).nullish(),
            lastScanStatusMessage: z.string().nullish(),
            unresolvedFindings: z.number()
          }).array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const { resources, totalCount, projectId } = await resourcesService.listResourcesWithDetails({
        dataSourceId,
        type,
        filter: req.query,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_RESOURCE_LIST,
          metadata: {
            dataSourceId,
            type,
            resourceIds: resources.map((resource) => resource.id),
            count: resources.length
          }
        }
      });

      return { resources, totalCount };
    }
  });

  // not exposed, for UI only
  server.route({
    method: "GET",
    url: "/:dataSourceId/available-resources",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: `list${sourceTypeId}DataSourceAvailableResources`,
      tags: [ApiDocsTags.SecretScanning],
      params: z.object({
        dataSourceId: z.string().uuid()
      }),
      response: {
        200: z.object({
          resources: z
            .object({
              externalId: z.string(),
              name: z.string(),
              isIncluded: z.boolean()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const { resources } = await resourcesService.listAvailableResources({ dataSourceId, type, actor: req.actor });

      return { resources };
    }
  });

  server.route({
    method: "GET",
    url: "/:dataSourceId/scans-dashboard",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: `list${sourceTypeId}DataSourceScansDashboard`,
      tags: [ApiDocsTags.SecretScanning],
      params: z.object({
        dataSourceId: z.string().uuid()
      }),
      response: {
        200: z.object({
          scans: SecretScanningScanSchema.extend({
            unresolvedFindings: z.number(),
            resolvedFindings: z.number(),
            resourceName: z.string()
          }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { dataSourceId } = req.params;

      const { scans, projectId } = await scansService.listScansWithDetails({ dataSourceId, type, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.SECRET_SCANNING_SCAN_LIST,
          metadata: {
            dataSourceId,
            type,
            count: scans.length
          }
        }
      });

      return { scans };
    }
  });
};
