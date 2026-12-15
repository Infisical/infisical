import { z } from "zod";

import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { IAC_MANAGEMENT } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { IacEngine } from "../models/iac-project-settings";
import { IacRunKind, IacRunStatus } from "../models/iac-run";
import { IAC_STATE_MAX_BYTES } from "../models/iac-state-document";
import { IacVariableCategory } from "../models/iac-variable";
import {
  IacRunJobSchema,
  IacRunSchema,
  IacStateSummarySchema,
  IacStateVersionSchema,
  IacVariableSchema,
  IacVcsConnectionSchema,
  IacSettingsSchema,
  IacStateLockSchema,
  serializeLock,
  serializeRun,
  serializeRunJob,
  serializeStateVersion,
  serializeVariable,
  serializeVcsConnection,
  serializeSettings
} from "./schemas";
import { TIacRouterServices } from "./types";

const AUTH = verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]);

const ProjectParams = z.object({
  projectId: z.string().trim().min(1).max(64).describe(IAC_MANAGEMENT.PROJECT.projectId)
});
const RunParams = ProjectParams.extend({ runId: z.string().uuid().describe(IAC_MANAGEMENT.RUN.runId) });
const VariableParams = ProjectParams.extend({
  variableId: z.string().uuid().describe(IAC_MANAGEMENT.VARIABLE.variableId)
});
const StateVersionParams = ProjectParams.extend({
  stateVersionId: z.string().uuid().describe(IAC_MANAGEMENT.STATE_VERSION.stateVersionId)
});

const Pagination = z.object({
  offset: z.coerce.number().int().min(0).max(100_000).default(0).describe(IAC_MANAGEMENT.PAGINATION.offset),
  limit: z.coerce.number().int().min(1).max(100).default(25).describe(IAC_MANAGEMENT.PAGINATION.limit)
});

const VariableBody = z.object({
  key: z.string().trim().min(1).max(255).describe(IAC_MANAGEMENT.VARIABLE.key),
  category: z.nativeEnum(IacVariableCategory).describe(IAC_MANAGEMENT.VARIABLE.category),
  // Not trimmed: whitespace in a value is the user's.
  value: z
    .string()
    .max(256 * 1024)
    .describe(IAC_MANAGEMENT.VARIABLE.value),
  isSensitive: z.boolean().default(false).describe(IAC_MANAGEMENT.VARIABLE.isSensitive),
  isHcl: z.boolean().default(false).describe(IAC_MANAGEMENT.VARIABLE.isHcl),
  description: z.string().trim().max(512).default("").describe(IAC_MANAGEMENT.VARIABLE.description)
});

export const registerIacRouter = async (server: FastifyZodProvider, services: TIacRouterServices) => {
  server.route({
    method: "GET",
    url: "/:projectId/settings",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacSettings",
      params: ProjectParams,
      response: { 200: z.object({ settings: IacSettingsSchema.describe(IAC_MANAGEMENT.SETTINGS.settings) }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const projectSettings = await services.iacProjectSettingsService.getProjectSettings({
        actor: req.actor,
        projectId: req.params.projectId
      });
      return { settings: serializeSettings(projectSettings) };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:projectId/settings",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "updateIacSettings",
      params: ProjectParams,
      body: z
        .object({
          engine: z.nativeEnum(IacEngine).optional().describe(IAC_MANAGEMENT.UPDATE_SETTINGS.engine),
          engineVersion: z.string().trim().max(32).optional().describe(IAC_MANAGEMENT.UPDATE_SETTINGS.engineVersion),
          customImage: z
            .string()
            .trim()
            .max(512)
            .nullable()
            .optional()
            .describe(IAC_MANAGEMENT.UPDATE_SETTINGS.customImage),
          customCommand: z
            .string()
            .trim()
            .max(2048)
            .nullable()
            .optional()
            .describe(IAC_MANAGEMENT.UPDATE_SETTINGS.customCommand),
          workingDirectory: z
            .string()
            .trim()
            .max(1024)
            .optional()
            .describe(IAC_MANAGEMENT.UPDATE_SETTINGS.workingDirectory),
          autoApply: z.boolean().optional().describe(IAC_MANAGEMENT.SETTINGS.autoApply),
          // Set one and null the other to switch executor.
          gatewayId: z.string().uuid().nullable().optional().describe(IAC_MANAGEMENT.UPDATE_SETTINGS.gatewayId),
          gatewayPoolId: z.string().uuid().nullable().optional().describe(IAC_MANAGEMENT.UPDATE_SETTINGS.gatewayPoolId)
        })
        .refine((body) => !(body.gatewayId && body.gatewayPoolId), {
          message: "Choose either a gateway or a gateway pool, not both"
        }),
      response: { 200: z.object({ settings: IacSettingsSchema.describe(IAC_MANAGEMENT.SETTINGS.settings) }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const { gatewayId, gatewayPoolId, ...settings } = req.body;
      const hasExecutor = gatewayId !== undefined || gatewayPoolId !== undefined;
      const projectSettings = await services.iacIntegrations.updateProjectSettings({
        actor: req.actor,
        projectId: req.params.projectId,
        settings: Object.values(settings).some((value) => value !== undefined) ? settings : undefined,
        executor: hasExecutor ? { gatewayId: gatewayId ?? null, gatewayPoolId: gatewayPoolId ?? null } : undefined
      });
      return { settings: serializeSettings(projectSettings) };
    }
  });

  server.route({
    method: "POST",
    url: "/:projectId/state/lock",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "lockIacState",
      params: ProjectParams,
      body: z.object({ reason: z.string().trim().max(512).default("").describe(IAC_MANAGEMENT.LOCK.lockReason) }),
      response: { 200: z.object({ lock: IacStateLockSchema }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const projectSettings = await services.iacProjectSettingsService.lock({
        actor: req.actor,
        projectId: req.params.projectId,
        reason: req.body.reason
      });
      return { lock: serializeLock(projectSettings) };
    }
  });

  server.route({
    method: "POST",
    url: "/:projectId/state/unlock",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "unlockIacState",
      params: ProjectParams,
      body: z.object({ force: z.boolean().default(false).describe(IAC_MANAGEMENT.LOCK.force) }),
      response: { 200: z.object({ lock: IacStateLockSchema }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const input = { actor: req.actor, projectId: req.params.projectId };
      if (!req.body.force) {
        return { lock: serializeLock(await services.iacProjectSettingsService.unlock(input)) };
      }
      const { projectSettings, endedRun } = await services.iacProjectSettingsService.forceUnlock(input);
      if (endedRun) await services.iacIntegrations.reportRun(endedRun);
      return { lock: serializeLock(projectSettings) };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/variables",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "listIacVariables",
      params: ProjectParams,
      response: { 200: z.object({ variables: IacVariableSchema.array().describe(IAC_MANAGEMENT.VARIABLE.variables) }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const variables = await services.iacVariableService.listVariables({
        actor: req.actor,
        projectId: req.params.projectId
      });
      return { variables: variables.map(serializeVariable) };
    }
  });

  server.route({
    method: "POST",
    url: "/:projectId/variables",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "createIacVariable",
      params: ProjectParams,
      body: VariableBody,
      response: { 200: z.object({ variable: IacVariableSchema.describe(IAC_MANAGEMENT.VARIABLE.createdVariable) }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const variable = await services.iacVariableService.createVariable({
        actor: req.actor,
        projectId: req.params.projectId,
        ...req.body
      });
      return { variable: serializeVariable(variable) };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:projectId/variables/:variableId",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "updateIacVariable",
      params: VariableParams,
      body: z.object({
        key: z.string().trim().min(1).max(255).optional().describe(IAC_MANAGEMENT.VARIABLE.key),
        category: z.nativeEnum(IacVariableCategory).optional().describe(IAC_MANAGEMENT.VARIABLE.category),
        value: z
          .string()
          .max(256 * 1024)
          .optional()
          .describe(IAC_MANAGEMENT.VARIABLE.value),
        isSensitive: z.boolean().optional().describe(IAC_MANAGEMENT.VARIABLE.isSensitive),
        isHcl: z.boolean().optional().describe(IAC_MANAGEMENT.VARIABLE.isHcl),
        description: z.string().trim().max(512).optional().describe(IAC_MANAGEMENT.VARIABLE.description)
      }),
      response: { 200: z.object({ variable: IacVariableSchema.describe(IAC_MANAGEMENT.VARIABLE.updatedVariable) }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const variable = await services.iacVariableService.updateVariable({
        actor: req.actor,
        projectId: req.params.projectId,
        variableId: req.params.variableId,
        ...req.body
      });
      return { variable: serializeVariable(variable) };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:projectId/variables/:variableId",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "deleteIacVariable",
      params: VariableParams,
      response: { 200: z.object({ variable: IacVariableSchema.describe(IAC_MANAGEMENT.VARIABLE.deletedVariable) }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const variable = await services.iacVariableService.deleteVariable({
        actor: req.actor,
        projectId: req.params.projectId,
        variableId: req.params.variableId
      });
      return { variable: serializeVariable({ variable, value: null }) };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/runs",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "listIacRuns",
      params: ProjectParams,
      querystring: Pagination.extend({
        // A single ?status=x arrives as a string.
        status: z
          .preprocess(
            (value) => (value === undefined || Array.isArray(value) ? value : [value]),
            z.nativeEnum(IacRunStatus).array().max(16).optional()
          )
          .describe(IAC_MANAGEMENT.RUN.status)
      }),
      response: {
        200: z.object({
          runs: IacRunSchema.array().describe(IAC_MANAGEMENT.RUN.runs),
          totalCount: z.number().describe(IAC_MANAGEMENT.RUN.totalCount)
        })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const { runs, totalCount } = await services.iacRunService.listRuns({
        actor: req.actor,
        projectId: req.params.projectId,
        statuses: req.query.status,
        limit: req.query.limit,
        offset: req.query.offset
      });
      return { runs: runs.map(serializeRun), totalCount };
    }
  });

  server.route({
    method: "POST",
    url: "/:projectId/runs",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "createIacRun",
      params: ProjectParams,
      body: z.object({
        kind: z.nativeEnum(IacRunKind).default(IacRunKind.PlanAndApply).describe(IAC_MANAGEMENT.RUN.createKind),
        message: z.string().trim().max(512).optional().describe(IAC_MANAGEMENT.RUN.createMessage),
        branch: z.string().trim().min(1).max(255).optional().describe(IAC_MANAGEMENT.RUN.createBranch)
      }),
      response: { 200: z.object({ run: IacRunSchema.describe(IAC_MANAGEMENT.RUN.run) }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const run = await services.iacIntegrations.startRun({
        actor: req.actor,
        projectId: req.params.projectId,
        ...req.body
      });
      return { run: serializeRun(run) };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/runs/:runId",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacRun",
      params: RunParams,
      response: {
        200: z.object({
          run: IacRunSchema.describe(IAC_MANAGEMENT.RUN.run),
          jobs: IacRunJobSchema.array().describe(IAC_MANAGEMENT.RUN.jobs)
        })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const { run, jobs } = await services.iacRunService.getRun({ actor: req.actor, ...req.params });
      return { run: serializeRun(run), jobs: jobs.map(serializeRunJob) };
    }
  });

  (["confirm", "discard", "cancel", "retry"] as const).forEach((action) => {
    server.route({
      method: "POST",
      url: `/:projectId/runs/:runId/${action}`,
      config: { rateLimit: writeLimit },
      schema: {
        operationId: `${action}IacRun`,
        params: RunParams,
        response: { 200: z.object({ run: IacRunSchema.describe(IAC_MANAGEMENT.RUN.run) }) }
      },
      onRequest: AUTH,
      handler: async (req) => {
        const input = { actor: req.actor, ...req.params };
        let run;
        if (action === "confirm") run = await services.iacRunService.confirmRun(input);
        else if (action === "discard") run = await services.iacRunService.discardRun(input);
        else if (action === "cancel") run = await services.iacRunService.cancelRun(input);
        else run = await services.iacRunService.retryRun(input);
        await services.iacIntegrations.reportRun(run);
        return { run: serializeRun(run) };
      }
    });
  });

  server.route({
    method: "GET",
    url: "/:projectId/runs/:runId/logs",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacRunLogs",
      params: RunParams,
      querystring: z.object({
        cursor: z
          .string()
          .regex(/^\d{1,19}$/)
          .optional()
          .describe(IAC_MANAGEMENT.RUN_LOGS.cursor)
      }),
      response: {
        200: z.object({
          text: z.string().describe(IAC_MANAGEMENT.RUN_LOGS.text),
          nextCursor: z.string().nullable().describe(IAC_MANAGEMENT.RUN_LOGS.nextCursor),
          isComplete: z.boolean().describe(IAC_MANAGEMENT.RUN_LOGS.isComplete)
        })
      }
    },
    onRequest: AUTH,
    handler: async (req) =>
      services.iacRunService.getLogs({ actor: req.actor, ...req.params, cursor: req.query.cursor ?? null })
  });

  server.route({
    method: "GET",
    url: "/:projectId/runs/:runId/plan",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacRunPlan",
      params: RunParams,
      // Shaped like the engine's `show -json` output with sensitive values replaced, or null before the plan finishes.
      response: {
        200: z.object({
          plan: z
            .object({
              resource_changes: z.unknown().array().describe(IAC_MANAGEMENT.PLAN.resourceChanges),
              resource_changes_omitted: z.number().describe(IAC_MANAGEMENT.PLAN.resourceChangesOmitted),
              output_changes: z
                .object({
                  name: z.string().describe(IAC_MANAGEMENT.PLAN.outputName),
                  actions: z.string().array().describe(IAC_MANAGEMENT.PLAN.outputActions),
                  before: z.unknown().describe(IAC_MANAGEMENT.PLAN.outputBefore),
                  after: z.unknown().describe(IAC_MANAGEMENT.PLAN.outputAfter),
                  after_unknown: z.boolean().describe(IAC_MANAGEMENT.PLAN.outputAfterUnknown),
                  sensitive: z.boolean().describe(IAC_MANAGEMENT.PLAN.outputSensitive)
                })
                .array()
                .describe(IAC_MANAGEMENT.PLAN.outputChanges)
            })
            .nullable()
            .describe(IAC_MANAGEMENT.PLAN.plan)
        })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const changes = await services.iacRunService.getPlanChanges({ actor: req.actor, ...req.params });
      return {
        plan: changes
          ? {
              resource_changes: changes.resourceChanges,
              resource_changes_omitted: changes.resourceChangesOmitted,
              output_changes: changes.outputChanges
            }
          : null
      };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/state",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacState",
      params: ProjectParams,
      response: {
        200: z.object({ state: IacStateSummarySchema.nullable().describe(IAC_MANAGEMENT.STATE_SUMMARY.currentState) })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const state = await services.iacStateService.getCurrent({ actor: req.actor, projectId: req.params.projectId });
      return { state: state ? { ...state, version: serializeStateVersion(state.version) } : null };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/state-versions",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "listIacStateVersions",
      params: ProjectParams,
      querystring: Pagination,
      response: {
        200: z.object({
          versions: IacStateVersionSchema.array().describe(IAC_MANAGEMENT.STATE_VERSION.versions),
          totalCount: z.number().describe(IAC_MANAGEMENT.STATE_VERSION.totalCount),
          currentStateVersionId: z.string().nullable().describe(IAC_MANAGEMENT.STATE_VERSION.currentStateVersionId)
        })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const { versions, ...rest } = await services.iacStateService.listVersions({
        actor: req.actor,
        projectId: req.params.projectId,
        ...req.query
      });
      return { versions: versions.map(serializeStateVersion), ...rest };
    }
  });

  // The file is stored byte for byte, so it is read as a buffer whatever content type the client names.
  await server.register(async (scope: FastifyZodProvider) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser(
      ["application/json", "application/octet-stream"],
      { parseAs: "buffer" },
      (_req, body, done) => {
        done(null, body);
      }
    );

    scope.route({
      method: "POST",
      url: "/:projectId/state-versions",
      bodyLimit: IAC_STATE_MAX_BYTES,
      config: { rateLimit: writeLimit },
      schema: {
        operationId: "importIacState",
        description:
          "Make an existing Terraform or OpenTofu state file the project's current state. Send the file itself as the request body. It is saved as a new state version; earlier versions are kept.",
        params: ProjectParams,
        body: z.instanceof(Buffer),
        response: {
          200: z.object({
            stateVersion: IacStateVersionSchema.describe(IAC_MANAGEMENT.STATE_VERSION.importedStateVersion)
          })
        }
      },
      onRequest: AUTH,
      handler: async (req) => {
        const { version, replacedStateVersionId, replacedVersion } = await services.iacStateService.importState({
          actor: req.actor,
          projectId: req.params.projectId,
          state: req.body
        });
        const stateVersion = serializeStateVersion(version);
        await services.auditLogRecorderService.record(req.actor, {
          projectId: req.params.projectId,
          event: {
            type: EventType.IAC_STATE_IMPORT,
            metadata: {
              stateVersionId: stateVersion.id,
              version: stateVersion.version,
              replacedStateVersionId,
              replacedVersion,
              lineage: stateVersion.lineage,
              resourceCount: stateVersion.resourceCount,
              sizeBytes: stateVersion.sizeBytes,
              checksum: stateVersion.checksum
            }
          }
        });
        return { stateVersion };
      }
    });
  });

  server.route({
    method: "GET",
    url: "/:projectId/state-versions/:stateVersionId",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacStateVersion",
      params: StateVersionParams,
      response: { 200: z.object({ state: IacStateSummarySchema.describe(IAC_MANAGEMENT.STATE_SUMMARY.state) }) }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const state = await services.iacStateService.getVersion({ actor: req.actor, ...req.params });
      return { state: { ...state, version: serializeStateVersion(state.version) } };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/state-versions/:stateVersionId/raw",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "downloadIacStateVersion",
      params: StateVersionParams
    },
    onRequest: AUTH,
    handler: async (req, reply) => {
      const { version, state } = await services.iacStateService.getRawState({ actor: req.actor, ...req.params });
      return reply
        .header("Content-Type", "application/json")
        .header("Content-Disposition", `attachment; filename="state-v${version.version}.tfstate"`)
        .send(state);
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/vcs-connection",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacVcsConnection",
      params: ProjectParams,
      response: {
        200: z.object({
          connection: IacVcsConnectionSchema.nullable().describe(IAC_MANAGEMENT.VCS_CONNECTION.connection)
        })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const connection = await services.iacVcsConnectionService.findConnection({
        actor: req.actor,
        projectId: req.params.projectId
      });
      return { connection: connection ? serializeVcsConnection(connection) : null };
    }
  });

  server.route({
    method: "PUT",
    url: "/:projectId/vcs-connection",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "saveIacVcsConnection",
      params: ProjectParams,
      body: z.object({
        appConnectionId: z.string().uuid().describe(IAC_MANAGEMENT.VCS_CONNECTION.appConnectionId),
        repository: z.string().trim().min(3).max(255).describe(IAC_MANAGEMENT.VCS_CONNECTION.repository),
        branch: z.string().trim().min(1).max(255).describe(IAC_MANAGEMENT.VCS_CONNECTION.branch),
        triggerPaths: z
          .string()
          .trim()
          .min(1)
          .max(1024)
          .array()
          .max(50)
          .default([])
          .describe(IAC_MANAGEMENT.VCS_CONNECTION.triggerPaths),
        speculativePlansEnabled: z
          .boolean()
          .default(true)
          .describe(IAC_MANAGEMENT.VCS_CONNECTION.speculativePlansEnabled),
        postPlanComments: z.boolean().default(true).describe(IAC_MANAGEMENT.VCS_CONNECTION.postPlanComments)
      }),
      response: {
        200: z.object({ connection: IacVcsConnectionSchema.describe(IAC_MANAGEMENT.VCS_CONNECTION.savedConnection) })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const connection = await services.iacIntegrations.connectRepository({
        actor: req.actor,
        projectId: req.params.projectId,
        ...req.body
      });
      return { connection: serializeVcsConnection(connection) };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:projectId/vcs-connection",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "deleteIacVcsConnection",
      params: ProjectParams,
      response: {
        200: z.object({ connection: IacVcsConnectionSchema.describe(IAC_MANAGEMENT.VCS_CONNECTION.deletedConnection) })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const connection = await services.iacIntegrations.disconnectRepository({
        actor: req.actor,
        projectId: req.params.projectId
      });
      return { connection: serializeVcsConnection(connection) };
    }
  });
};
