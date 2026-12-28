import { ForbiddenError } from "@casl/ability";
import { McpServer, StandardSchemaWithJSON, ToolAnnotations } from "@modelcontextprotocol/server";
import { FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import { OrganizationActionScope } from "@app/db/schemas";
import type { TActorAuditConfig } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import type { TMcpAccessService } from "@app/domains/platform/oauth-server/ce/module";
import type { TSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { AuthMode } from "@app/lib/auth/actor-types";
import {
  BadRequestError,
  ConflictError,
  ForbiddenRequestError,
  NotFoundError,
  RateLimitError,
  ServerBusyError,
  UnauthorizedError
} from "@app/lib/errors";
import { causeOf } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { isScopeNarrowedRequest } from "@app/lib/request-context/oauth-delegation";
import { toHttpError } from "@app/server/lib/domain-errors";
import { getPermissionDenialDetails } from "@app/server/plugins/audit-log-permission-denied";
import { TPostHogEvent } from "@app/services/telemetry/telemetry-types";

export type TMcpToolServices = {
  mcpAccessService: Pick<TMcpAccessService, "assertOrgMcpAccess">;
  sessionService: Pick<TSessionService, "markSessionUsed">;
};

export const ProjectIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(36)
  .describe("The project ID, from secrets-management.list-projects.");

// The SDK validates arguments through Standard Schema, which zod 3 implements, and advertises them in tools/list
// as JSON Schema, which zod 3 cannot produce on its own.
const $toToolInput = <T extends z.ZodTypeAny>(schema: T) => {
  // Every field written out in full: a schema reused for two fields would otherwise become a $ref, which some clients
  // do not follow.
  const jsonSchema = () =>
    zodToJsonSchema(schema, { $refStrategy: "none", pipeStrategy: "input" }) as Record<string, unknown>;
  return {
    "~standard": { ...schema["~standard"], jsonSchema: { input: jsonSchema, output: jsonSchema } }
  } as StandardSchemaWithJSON<z.input<T>, z.output<T>>;
};

const $getToolErrorMessage = (error: unknown, toolName: string, actorId: string) => {
  if (error instanceof PermissionDeniedError && error.denial) {
    return `You are not allowed to ${error.denial.action} on ${error.denial.subject}`;
  }
  if (error instanceof ForbiddenError) return `You are not allowed to ${error.action} on ${error.subjectType}`;
  // Services validate some input themselves, such as a dynamic secret's provider inputs. The REST routes return
  // these issues as a 422.
  if (error instanceof ZodError) {
    return `Invalid input: ${error.issues
      .map(({ path, message }) => (path.length ? `${path.join(".")}: ${message}` : message))
      .join("; ")}`;
  }
  const httpError = error instanceof Error ? toHttpError(error) : error;
  if (
    httpError instanceof BadRequestError ||
    httpError instanceof NotFoundError ||
    httpError instanceof ForbiddenRequestError ||
    httpError instanceof UnauthorizedError ||
    httpError instanceof ConflictError ||
    httpError instanceof RateLimitError ||
    httpError instanceof ServerBusyError
  ) {
    return httpError.message;
  }

  logger.error(error, `MCP tool call failed [tool=${toolName}] [actorId=${actorId}]`);
  return "Something went wrong while running this tool. Try again, and contact support if it keeps happening.";
};

const $getToolDenial = (error: unknown) =>
  getPermissionDenialDetails(error) ?? (error instanceof ForbiddenRequestError ? { errorName: error.name } : undefined);

// What every product's tools get: the caller, the scopes they were granted, and the helpers that keep each tool
// audited, narrowed by its scopes and safe to report errors from.
export const createMcpToolContext = (
  server: FastifyZodProvider,
  req: FastifyRequest,
  mcpServer: McpServer,
  scopes: string[],
  { mcpAccessService, sessionService }: TMcpToolServices
) => {
  const { audit } = req.actor;
  const mcpAudit: TActorAuditConfig = {
    org: () => audit.org(),
    project: (projectId) => audit.project(projectId),
    eventClasses: (projectId) => audit.eventClasses(projectId),
    origin: () => ({ ...audit.origin(), userAgentType: UserAgentType.REMOTE_MCP })
  };
  const mcpActor = Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(req.actor),
      audit: { value: mcpAudit, enumerable: true }
    }
  ) as typeof req.actor;
  const actor = { actor: mcpActor };
  const auditLogInfo = { ...req.auditLogInfo, userAgentType: UserAgentType.REMOTE_MCP };

  // Analytics must never turn a tool call that already succeeded into an error.
  const sendEvent = async (event: TPostHogEvent) => {
    try {
      await server.services.telemetry.sendPostHogEvents({ ...event, channel: UserAgentType.REMOTE_MCP });
    } catch (error) {
      logger.error(error, `Failed to send MCP analytics event [event=${event.event}] [actorId=${req.actor.id}]`);
    }
  };

  // Feeds Last Used on the organization's MCP connections list, so it runs only once the user is known to still be a
  // member: a removed member's refused calls must not make the connection look active. Bookkeeping must never fail or
  // slow a tool call.
  const markConnectionUsed = () => {
    if (req.auth.authMode !== AuthMode.OAUTH) return;
    const { tokenVersionId, sessionLastUsed } = req.auth;
    if (!sessionLastUsed) return;
    void sessionService.markSessionUsed(tokenVersionId, sessionLastUsed).catch((error) => {
      logger.error(error, `Failed to record MCP connection use [actorId=${req.actor.id}]`);
    });
  };

  const registerTool = <T extends z.ZodTypeAny>(
    name: string,
    config: { description: string; inputSchema: T; annotations: ToolAnnotations },
    run: (args: z.output<T>) => Promise<unknown>,
    options: { resolveDenialProjectId?: () => Promise<string | null> } = {}
  ) => {
    mcpServer.registerTool(name, { ...config, inputSchema: $toToolInput(config.inputSchema) }, async (args) => {
      const toToolError = (error: unknown) => ({
        content: [{ type: "text" as const, text: $getToolErrorMessage(error, name, req.actor.id) }],
        isError: true
      });

      // Checked on every call because turning MCP access off keeps existing connections. It is the org's setting, not
      // a refusal of this user, so it isn't recorded as a permission denial. Its refusal carries no permission check,
      // so it is reported in HTTP terms, which the error message reads.
      try {
        await mcpAccessService.assertOrgMcpAccess(req.actor);
      } catch (error) {
        return toToolError(error instanceof Error ? toHttpError(error) : error);
      }

      try {
        // Scopes narrow a delegated token through the request context. Refuse rather than run unnarrowed if a
        // change in how the SDK dispatches tools ever loses it.
        if (!isScopeNarrowedRequest()) {
          throw new Error("OAuth scopes missing from the request context");
        }

        // The same check consent ran, repeated because a connection outlives it: it refuses a user who has left the org
        // or no longer meets its SSO enforcement. Not every tool reaches a permission check of its own (secrets-management.list-projects).
        await server.services.orgPermissionService.getOrgPermission({
          actor: req.actor,
          scope: OrganizationActionScope.ParentOrganization
        });
        markConnectionUsed();

        return { content: [{ type: "text" as const, text: JSON.stringify(await run(args)) }] };
      } catch (error) {
        // The error never reaches the route's onError hook, which records denials for REST routes. Unlike that hook,
        // a ForbiddenRequestError counts: in a tool it is always a refusal of what the user asked for, such as
        // secrets-management.create-project without the org permission or a tool the connection's scopes don't cover.
        const denial = $getToolDenial(error) ?? $getToolDenial(causeOf(error));
        if (denial) {
          void (async () => {
            let { projectId } = args as { projectId?: string };
            if (!projectId && options.resolveDenialProjectId) {
              try {
                projectId = (await options.resolveDenialProjectId()) ?? undefined;
              } catch {
                projectId = undefined;
              }
            }
            await server.services.auditLog.recordPermissionDenied({
              ...auditLogInfo,
              orgId: req.actor.orgId,
              projectId,
              metadata: { ...denial, route: `MCP tool ${name}`, method: req.method }
            });
          })();
        }

        return toToolError(error);
      }
    });
  };

  return { server, req, scopes, actor, auditLogInfo, sendEvent, registerTool };
};

export type TMcpToolContext = ReturnType<typeof createMcpToolContext>;
