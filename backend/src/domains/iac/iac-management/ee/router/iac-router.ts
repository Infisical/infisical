import { z } from "zod";

import { EventType } from "@app/domains/platform/audit-log/ce/module";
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

const ProjectParams = z.object({ projectId: z.string().trim().min(1).max(64) });
const RunParams = ProjectParams.extend({ runId: z.string().uuid() });
const VariableParams = ProjectParams.extend({ variableId: z.string().uuid() });
const StateVersionParams = ProjectParams.extend({ stateVersionId: z.string().uuid() });

const Pagination = z.object({
  offset: z.coerce.number().int().min(0).max(100_000).default(0).describe("How many items to skip."),
  limit: z.coerce.number().int().min(1).max(100).default(25).describe("How many items to return, at most 100.")
});

const VariableBody = z.object({
  key: z.string().trim().min(1).max(255).describe("The variable's name, unique within its category."),
  category: z
    .nativeEnum(IacVariableCategory)
    .describe("Whether runs receive it as an engine input variable or as an environment variable."),
  // Not trimmed: whitespace in a value is the user's.
  value: z
    .string()
    .max(256 * 1024)
    .describe("The value runs receive."),
  isSensitive: z.boolean().default(false).describe("Hides the value from API responses and masks it in run logs."),
  isHcl: z.boolean().default(false).describe("Parses the value as HCL instead of a string."),
  description: z.string().trim().max(512).default("").describe("A note on what the variable is for.")
});

export const registerIacRouter = async (server: FastifyZodProvider, services: TIacRouterServices) => {
  server.route({
    method: "GET",
    url: "/:projectId/settings",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacSettings",
      params: ProjectParams,
      response: { 200: z.object({ settings: IacSettingsSchema }) }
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
          engine: z.nativeEnum(IacEngine).optional(),
          engineVersion: z.string().trim().max(32).optional(),
          customImage: z.string().trim().max(512).nullable().optional(),
          customCommand: z.string().trim().max(2048).nullable().optional(),
          workingDirectory: z.string().trim().max(1024).optional(),
          autoApply: z.boolean().optional(),
          // Set one and null the other to switch executor.
          gatewayId: z.string().uuid().nullable().optional(),
          gatewayPoolId: z.string().uuid().nullable().optional()
        })
        .refine((body) => !(body.gatewayId && body.gatewayPoolId), {
          message: "Choose either a gateway or a gateway pool, not both"
        }),
      response: { 200: z.object({ settings: IacSettingsSchema }) }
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
      body: z.object({ reason: z.string().trim().max(512).default("") }),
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
      body: z.object({ force: z.boolean().default(false) }),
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
      response: { 200: z.object({ variables: IacVariableSchema.array() }) }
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
      response: { 200: z.object({ variable: IacVariableSchema }) }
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
        key: z.string().trim().min(1).max(255).optional(),
        category: z.nativeEnum(IacVariableCategory).optional(),
        value: z
          .string()
          .max(256 * 1024)
          .optional(),
        isSensitive: z.boolean().optional(),
        isHcl: z.boolean().optional(),
        description: z.string().trim().max(512).optional()
      }),
      response: { 200: z.object({ variable: IacVariableSchema }) }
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
      response: { 200: z.object({ variable: IacVariableSchema }) }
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
        status: z.preprocess(
          (value) => (value === undefined || Array.isArray(value) ? value : [value]),
          z.nativeEnum(IacRunStatus).array().max(16).optional()
        )
      }),
      response: { 200: z.object({ runs: IacRunSchema.array(), totalCount: z.number() }) }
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
        kind: z.nativeEnum(IacRunKind).default(IacRunKind.PlanAndApply),
        message: z.string().trim().max(512).optional(),
        // Defaults to the branch the project tracks.
        branch: z.string().trim().min(1).max(255).optional()
      }),
      response: { 200: z.object({ run: IacRunSchema }) }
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
      response: { 200: z.object({ run: IacRunSchema, jobs: IacRunJobSchema.array() }) }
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
        response: { 200: z.object({ run: IacRunSchema }) }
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
      }),
      response: {
        200: z.object({ text: z.string(), nextCursor: z.string().nullable(), isComplete: z.boolean() })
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
              resource_changes: z
                .unknown()
                .array()
                .describe("Each resource the plan would change, including resources that only move to a new address."),
              output_changes: z
                .object({
                  name: z.string(),
                  actions: z.string().array(),
                  before: z.unknown(),
                  after: z.unknown(),
                  after_unknown: z.boolean().describe("Whether the new value is only known after the apply."),
                  sensitive: z.boolean()
                })
                .array()
                .describe("Each output the plan would change.")
            })
            .nullable()
        })
      }
    },
    onRequest: AUTH,
    handler: async (req) => {
      const changes = await services.iacRunService.getPlanChanges({ actor: req.actor, ...req.params });
      return {
        plan: changes ? { resource_changes: changes.resourceChanges, output_changes: changes.outputChanges } : null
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
      response: { 200: z.object({ state: IacStateSummarySchema.nullable() }) }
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
          versions: IacStateVersionSchema.array(),
          totalCount: z.number(),
          currentStateVersionId: z.string().nullable()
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
        response: { 200: z.object({ stateVersion: IacStateVersionSchema }) }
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
      response: { 200: z.object({ state: IacStateSummarySchema }) }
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
      response: { 200: z.object({ connection: IacVcsConnectionSchema.nullable() }) }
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
        appConnectionId: z.string().uuid(),
        repository: z.string().trim().min(3).max(255),
        branch: z.string().trim().min(1).max(255),
        triggerPaths: z.string().trim().min(1).max(1024).array().max(50).default([]),
        speculativePlansEnabled: z.boolean().default(true),
        postPlanComments: z.boolean().default(true)
      }),
      response: { 200: z.object({ connection: IacVcsConnectionSchema }) }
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
      response: { 200: z.object({ connection: IacVcsConnectionSchema }) }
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
