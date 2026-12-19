import { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
import { PostHogEventTypes, TTelemetryRecorder } from "@app/domains/lib/telemetry";
import {
  EventType,
  type TAuditLogApprovalRequestSubject,
  type TAuditLogRecorderService
} from "@app/domains/platform/audit-log/ce/module";
import { APPROVAL_POLICY_AUTO_APPROVAL } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { withRoutePrefix } from "@app/server/lib/with-route-prefix";
import { isUserSessionAuth } from "@app/server/plugins/auth/inject-identity";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { getAutoApprovalSummary } from "../models/auto-approval-rules";
import {
  ApprovalAuditAction,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  PKI_APPROVAL_POLICY_TYPES
} from "../models/enums";
import type { TApprovalAccessService } from "../services/access/service";
import type { TAutoApprovalService } from "../services/auto-approval/service";
import type { TApprovalDecisionService } from "../services/decisions/service";
import type { TApprovalGrantService } from "../services/grants/service";
import type { TApprovalPolicyService, TCreatePolicyInput, TUpdatePolicyInput } from "../services/policies/service";
import type { TApprovalRequestService, TCreateRequestInput } from "../services/requests/service";
import {
  AutoApprovalCatalogSchema,
  AutoApprovalSelectedSchema,
  AutoApprovalSiblingsSchema
} from "./auto-approval-schemas";

export type TApprovalPolicyRouterServices = {
  approvalPolicyService: TApprovalPolicyService;
  approvalRequestService: TApprovalRequestService;
  approvalDecisionService: TApprovalDecisionService;
  approvalGrantService: TApprovalGrantService;
  approvalAccessService: TApprovalAccessService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

const RequestIdParams = z.object({
  requestId: z.string().uuid()
});

const GrantIdParams = z.object({
  grantId: z.string().uuid()
});

type TAutoApprovalScopeQuery = { scope: ApprovalPolicyScope; scopeId: string };
type TAutoApprovalOptionsQuery = TAutoApprovalScopeQuery & {
  connectionId: string;
  subject: string;
  constraint: string;
  search?: string;
  siblings: Record<string, string[]>;
  selected: string[];
};

export type TAutoApprovalEndpointHandlers = {
  getCatalog: (
    query: TAutoApprovalScopeQuery,
    actor: FastifyRequest["actor"]
  ) => ReturnType<TAutoApprovalService["getCatalog"]>;
  listOptions: (
    query: TAutoApprovalOptionsQuery,
    actor: FastifyRequest["actor"]
  ) => ReturnType<TAutoApprovalService["listOptions"]>;
};

export type TAutoApprovalEndpointsConfig = {
  scopeSchema?: z.ZodType<ApprovalPolicyScope>;
  handlers?: TAutoApprovalEndpointHandlers;
};

export type TApprovalPolicyEndpointsConfig = {
  createPolicySchema: z.ZodType<unknown>;
  updatePolicySchema: z.ZodType<unknown>;
  policyResponseSchema: z.ZodObject<z.ZodRawShape>;
  createRequestSchema?: z.ZodType<Omit<TCreateRequestInput, "requesterName" | "requesterEmail" | "machineIdentityId">>;
  requestResponseSchema: z.ZodObject<z.ZodRawShape>;
  grantResponseSchema: z.ZodObject<z.ZodRawShape>;
  inputsSchema: z.ZodType<unknown>;
  checkPolicyMatchResponseSchema: z.ZodObject<z.ZodRawShape>;
  // Whether callers may open an approval request directly. Policy types whose requests are
  // only ever created server-side, as part of the flow being gated, must leave this off.
  allowRequestCreation?: boolean;
  // Auth modes the request actions accept. Policy administration stays JWT-only regardless; a type
  // whose requests are raised and reviewed by delegated tokens widens this.
  requestAuthModes?: AuthMode[];
};

// A type gets either the whole set of endpoints or, when its policies live elsewhere, only the auto-approval lookups.
export type TApprovalPolicyTypeRoutes =
  | { endpoints: "all"; config: TApprovalPolicyEndpointsConfig }
  | { endpoints: "auto-approval"; config: TAutoApprovalEndpointsConfig };

// The per-type schemas and the subject of a request's audit event belong to the products, which the module can't
// import, so the mount site passes them in.
export type TApprovalPolicyRouterConfig = {
  types: Partial<Record<ApprovalPolicyType, TApprovalPolicyTypeRoutes>>;
  getRequestSubjectMetadata: (request: { type: string; requestData: unknown }) => TAuditLogApprovalRequestSubject;
};

const refineAutoApprovalScopeId = ({ scope, id }: { scope: ApprovalPolicyScope; id: string }, ctx: z.RefinementCtx) => {
  if (scope !== ApprovalPolicyScope.Project && !z.string().uuid().safeParse(id).success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: `Invalid ${scope} ID` });
  }
};

// A type whose policies aren't on these endpoints (secret change) passes its own handlers, so its product
// service keeps deciding who may read the catalog and which checks it offers.
const registerAutoApprovalEndpoints = (
  server: FastifyZodProvider,
  services: TApprovalPolicyRouterServices,
  policyType: ApprovalPolicyType,
  {
    scopeSchema = z.nativeEnum(ApprovalPolicyScope),
    handlers = {
      getCatalog: ({ scope, scopeId }, actor) =>
        services.approvalPolicyService.getAutoApprovalCatalog(policyType, scope, scopeId, actor),
      listOptions: (query, actor) => services.approvalPolicyService.listAutoApprovalOptions(policyType, query, actor)
    }
  }: TAutoApprovalEndpointsConfig = {}
) => {
  server.route({
    method: "GET",
    url: "/auto-approval/catalog",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getApprovalPolicyAutoApprovalCatalog",
      description:
        "List the App Connections auto-approval rules can use for a policy's scope, with what each one can check",
      querystring: z
        .object({
          scope: scopeSchema.describe(APPROVAL_POLICY_AUTO_APPROVAL.catalogScope),
          id: z.string().trim().min(1).max(36).describe(APPROVAL_POLICY_AUTO_APPROVAL.catalogScopeId)
        })
        .superRefine(refineAutoApprovalScopeId),
      response: {
        200: AutoApprovalCatalogSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { apps, fieldApps, requesterApps, ai, connections } = await handlers.getCatalog(
        { scope: req.query.scope, scopeId: req.query.id },
        req.actor
      );

      return { apps, fieldApps, requesterApps, ai, connections };
    }
  });

  server.route({
    method: "GET",
    url: "/auto-approval/options",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listApprovalPolicyAutoApprovalOptions",
      description: "List the values a condition can check, read from the connected service",
      querystring: z
        .object({
          scope: scopeSchema.describe(APPROVAL_POLICY_AUTO_APPROVAL.catalogScope),
          id: z.string().trim().min(1).max(36).describe(APPROVAL_POLICY_AUTO_APPROVAL.catalogScopeId),
          connectionId: z.string().uuid().describe(APPROVAL_POLICY_AUTO_APPROVAL.optionsConnectionId),
          subject: z.string().trim().min(1).max(64).describe(APPROVAL_POLICY_AUTO_APPROVAL.optionsSubject),
          constraint: z.string().trim().min(1).max(64).describe(APPROVAL_POLICY_AUTO_APPROVAL.optionsConstraint),
          search: z.string().trim().max(255).optional().describe(APPROVAL_POLICY_AUTO_APPROVAL.optionsSearch),
          siblings: AutoApprovalSiblingsSchema,
          selected: AutoApprovalSelectedSchema
        })
        .superRefine(refineAutoApprovalScopeId),
      response: {
        200: z.object({
          options: z.object({ value: z.string(), label: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { scope, id, ...rest } = req.query;
      return handlers.listOptions({ scope, scopeId: id, ...rest }, req.actor);
    }
  });
};

const registerApprovalPolicyEndpoints = (
  server: FastifyZodProvider,
  services: TApprovalPolicyRouterServices,
  policyType: ApprovalPolicyType,
  getRequestSubjectMetadata: TApprovalPolicyRouterConfig["getRequestSubjectMetadata"],
  {
    createPolicySchema,
    updatePolicySchema,
    policyResponseSchema,
    createRequestSchema,
    requestResponseSchema,
    grantResponseSchema,
    inputsSchema,
    checkPolicyMatchResponseSchema,
    allowRequestCreation = true,
    requestAuthModes = [AuthMode.JWT]
  }: TApprovalPolicyEndpointsConfig
) => {
  const recordPkiTelemetry = (req: FastifyRequest, event: PostHogEventTypes, projectId: string) => {
    if (!PKI_APPROVAL_POLICY_TYPES.includes(policyType)) return;
    services.telemetry.record(req, {
      event,
      organizationId: req.actor.orgId,
      properties: { policyType, orgId: req.actor.orgId, projectId }
    });
  };

  const requestAuditMetadata = <T extends object>(
    request: {
      id: string;
      type: string;
      requestData: unknown;
      requesterName: string;
      requesterEmail: string;
    },
    details: T
  ) => ({
    policyType: request.type,
    approvalRequestId: request.id,
    requesterName: request.requesterName,
    requesterEmail: request.requesterEmail,
    ...details,
    ...getRequestSubjectMetadata(request)
  });

  server.route({
    method: "POST",
    url: "/",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createApprovalPolicy",
      description: "Create approval policy",
      body: createPolicySchema,
      response: {
        200: z.object({
          policy: policyResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { policy } = await services.approvalPolicyService.create(
        policyType,
        req.body as TCreatePolicyInput,
        req.actor
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId: policy.projectId,
        event: {
          type: EventType.APPROVAL_POLICY_CREATE,
          metadata: {
            policyType,
            name: policy.name
          }
        }
      });

      recordPkiTelemetry(req, PostHogEventTypes.PkiApprovalPolicyCreated, policy.projectId);

      return { policy };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listApprovalPolicies",
      description: "List approval policies",
      querystring: z.object({
        scope: z.nativeEnum(ApprovalPolicyScope),
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          policies: z.array(policyResponseSchema)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { policies, projectId } = await services.approvalPolicyService.list(
        policyType,
        req.query.scope,
        req.query.id,
        req.actor
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.APPROVAL_POLICY_LIST,
          metadata: {
            policyType,
            count: policies.length
          }
        }
      });

      return { policies };
    }
  });

  server.route({
    method: "GET",
    url: "/:policyId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getApprovalPolicy",
      description: "Get approval policy",
      params: z.object({
        policyId: z.string().uuid()
      }),
      response: {
        200: z.object({
          policy: policyResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { policy } = await services.approvalPolicyService.getById(req.params.policyId, req.actor, policyType);

      await services.auditLogRecorderService.record(req.actor, {
        projectId: policy.projectId,
        event: {
          type: EventType.APPROVAL_POLICY_GET,
          metadata: {
            policyType,
            policyId: policy.id,
            name: policy.name
          }
        }
      });

      return { policy };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:policyId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateApprovalPolicy",
      description: "Update approval policy",
      params: z.object({
        policyId: z.string().uuid()
      }),
      body: updatePolicySchema,
      response: {
        200: z.object({
          policy: policyResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { policy } = await services.approvalPolicyService.updateById(
        req.params.policyId,
        req.body as TUpdatePolicyInput,
        req.actor,
        policyType
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId: policy.projectId,
        event: {
          type: EventType.APPROVAL_POLICY_UPDATE,
          metadata: {
            policyType,
            policyId: policy.id,
            name: policy.name
          }
        }
      });

      recordPkiTelemetry(req, PostHogEventTypes.PkiApprovalPolicyUpdated, policy.projectId);

      return { policy };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:policyId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteApprovalPolicy",
      description: "Delete approval policy",
      params: z.object({
        policyId: z.string().uuid()
      }),
      response: {
        200: z.object({
          policyId: z.string().uuid()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { policyId, projectId } = await services.approvalPolicyService.deleteById(
        req.params.policyId,
        req.actor,
        policyType
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.APPROVAL_POLICY_DELETE,
          metadata: {
            policyType,
            policyId
          }
        }
      });

      recordPkiTelemetry(req, PostHogEventTypes.PkiApprovalPolicyDeleted, projectId);

      return { policyId };
    }
  });

  if (allowRequestCreation) {
    registerAutoApprovalEndpoints(server, services, policyType);
  }

  server.route({
    method: "GET",
    url: "/requests",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listApprovalRequests",
      description: "List approval requests",
      querystring: z.object({
        scope: z.nativeEnum(ApprovalPolicyScope),
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          requests: z.array(requestResponseSchema)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { requests, projectId } = await services.approvalRequestService.listRequests(
        policyType,
        req.query.scope,
        req.query.id,
        req.actor
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.APPROVAL_REQUEST_LIST,
          metadata: {
            policyType,
            count: requests.length
          }
        }
      });

      return { requests };
    }
  });

  if (allowRequestCreation) {
    if (!createRequestSchema) {
      throw new Error(`createRequestSchema is required when request creation is enabled for ${policyType}`);
    }

    server.route({
      method: "POST",
      url: "/requests",
      config: {
        rateLimit: writeLimit
      },
      schema: {
        operationId: "createApprovalRequest",
        description: "Create approval request",
        body: createRequestSchema,
        response: {
          200: z.object({
            request: requestResponseSchema
          })
        }
      },
      onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
      handler: async (req) => {
        let requesterName: string;
        let requesterEmail: string;
        let machineIdentityId: string | undefined;

        if (isUserSessionAuth(req.auth)) {
          requesterName = `${req.auth.user.firstName ?? ""} ${req.auth.user.lastName ?? ""}`.trim();
          requesterEmail = req.auth.user.email ?? "";
        } else if (req.auth.authMode === AuthMode.IDENTITY_ACCESS_TOKEN) {
          requesterName = req.auth.identityName ?? "Machine Identity";
          requesterEmail = "";
          machineIdentityId = req.auth.identityId;
        } else {
          throw new RuleViolationError({ message: "Unsupported auth mode for approval requests." });
        }

        const { request, grantId } = await services.approvalRequestService.createRequest(
          policyType,
          {
            requesterName,
            requesterEmail,
            machineIdentityId,
            ...req.body
          },
          req.actor
        );

        await services.auditLogRecorderService.record(req.actor, {
          projectId: request.projectId,
          event: (await services.approvalAccessService.buildAuditEvent({
            action: ApprovalAuditAction.RequestCreated,
            request,
            actorId: req.actor.id
          })) ?? {
            type: EventType.APPROVAL_REQUEST_CREATE,
            metadata: requestAuditMetadata(request, {
              justification: req.body.justification || undefined,
              requestDuration: req.body.requestDuration || "infinite"
            })
          }
        });

        const autoApprovalSummary = request.autoApprovedAt
          ? getAutoApprovalSummary(request.autoApprovalEvidence)
          : null;
        if (autoApprovalSummary) {
          await services.auditLogRecorderService.record(req.actor, {
            actor: { type: ActorType.PLATFORM, metadata: {} },
            projectId: request.projectId,
            event: (await services.approvalAccessService.buildAuditEvent({
              action: ApprovalAuditAction.RequestAutoApproved,
              request,
              grantId,
              actorId: req.actor.id
            })) ?? {
              type: EventType.APPROVAL_REQUEST_AUTO_APPROVE,
              metadata: requestAuditMetadata(request, autoApprovalSummary)
            }
          });
        }

        recordPkiTelemetry(req, PostHogEventTypes.PkiApprovalRequestCreated, request.projectId);

        return { request };
      }
    });
  }

  server.route({
    method: "GET",
    url: "/requests/:requestId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getApprovalRequest",
      description: "Get approval request",
      params: RequestIdParams,
      response: {
        200: z.object({
          request: requestResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { request } = await services.approvalRequestService.getRequestById(req.params.requestId, req.actor);

      await services.auditLogRecorderService.record(req.actor, {
        projectId: request.projectId,
        event: {
          type: EventType.APPROVAL_REQUEST_GET,
          metadata: requestAuditMetadata(request, {
            status: request.status
          })
        }
      });

      return { request };
    }
  });

  server.route({
    method: "POST",
    url: "/requests/:requestId/approve",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "approveApprovalRequest",
      description: "Approve approval request",
      params: RequestIdParams,
      body: z.object({
        comment: auditSafeText(z.string(), { allowMultiline: true }).optional()
      }),
      response: {
        200: z.object({
          request: requestResponseSchema
        })
      }
    },
    onRequest: verifyAuth(requestAuthModes),
    handler: async (req) => {
      const { request } = await services.approvalDecisionService.approveRequest(
        req.params.requestId,
        req.body,
        req.actor,
        policyType
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId: request.projectId,
        event: (await services.approvalAccessService.buildAuditEvent({
          action: ApprovalAuditAction.RequestReviewed,
          request,
          actorId: req.actor.id,
          comment: req.body.comment
        })) ?? {
          type: EventType.APPROVAL_REQUEST_APPROVE,
          metadata: requestAuditMetadata(request, {
            comment: req.body.comment
          })
        }
      });

      const telemetry = await services.approvalAccessService.buildTelemetryEvent({
        action: ApprovalAuditAction.RequestReviewed,
        request,
        distinctId: getTelemetryDistinctId(req),
        decision: "approved"
      });
      if (telemetry) services.telemetry.record(req, telemetry);

      return { request };
    }
  });

  server.route({
    method: "POST",
    url: "/requests/:requestId/break-glass",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "breakGlassApprovalRequest",
      description: "Self-approve an approval request, bypassing its policy",
      params: RequestIdParams,
      body: z.object({
        bypassReason: auditSafeText(z.string().min(10).max(500), { allowMultiline: true })
      }),
      response: {
        200: z.object({
          request: requestResponseSchema
        })
      }
    },
    onRequest: verifyAuth(requestAuthModes),
    handler: async (req) => {
      const { request, bypassMetadata } = await services.approvalDecisionService.approveRequest(
        req.params.requestId,
        req.body,
        req.actor,
        policyType
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId: request.projectId,
        event: (await services.approvalAccessService.buildAuditEvent({
          action: ApprovalAuditAction.RequestBypassed,
          request,
          grantId: bypassMetadata?.grantId,
          actorId: req.actor.id,
          bypassReason: req.body.bypassReason
        })) ?? {
          type: EventType.APPROVAL_REQUEST_APPROVE,
          metadata: requestAuditMetadata(request, {
            comment: req.body.bypassReason
          })
        }
      });

      const telemetry = await services.approvalAccessService.buildTelemetryEvent({
        action: ApprovalAuditAction.RequestBypassed,
        request,
        distinctId: getTelemetryDistinctId(req),
        decision: "approved"
      });
      if (telemetry) services.telemetry.record(req, telemetry);

      return { request };
    }
  });

  server.route({
    method: "POST",
    url: "/requests/:requestId/reject",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "rejectApprovalRequest",
      description: "Reject approval request",
      params: RequestIdParams,
      body: z.object({
        comment: auditSafeText(z.string(), { allowMultiline: true }).optional()
      }),
      response: {
        200: z.object({
          request: requestResponseSchema
        })
      }
    },
    onRequest: verifyAuth(requestAuthModes),
    handler: async (req) => {
      const { request } = await services.approvalDecisionService.rejectRequest(
        req.params.requestId,
        req.body,
        req.actor,
        policyType
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId: request.projectId,
        event: (await services.approvalAccessService.buildAuditEvent({
          action: ApprovalAuditAction.RequestReviewed,
          request,
          actorId: req.actor.id,
          comment: req.body.comment
        })) ?? {
          type: EventType.APPROVAL_REQUEST_REJECT,
          metadata: requestAuditMetadata(request, {
            comment: req.body.comment
          })
        }
      });

      const telemetry = await services.approvalAccessService.buildTelemetryEvent({
        action: ApprovalAuditAction.RequestReviewed,
        request,
        distinctId: getTelemetryDistinctId(req),
        decision: "rejected"
      });
      if (telemetry) services.telemetry.record(req, telemetry);

      return { request };
    }
  });

  server.route({
    method: "POST",
    url: "/requests/:requestId/cancel",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "cancelApprovalRequest",
      description: "Cancel approval request",
      params: RequestIdParams,
      response: {
        200: z.object({
          request: requestResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { request } = await services.approvalRequestService.cancelRequest(req.params.requestId, req.actor);

      await services.auditLogRecorderService.record(req.actor, {
        projectId: request.projectId,
        event: {
          type: EventType.APPROVAL_REQUEST_CANCEL,
          metadata: requestAuditMetadata(request, {})
        }
      });

      return { request };
    }
  });

  server.route({
    method: "GET",
    url: "/grants",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listApprovalGrants",
      description: "List approval grants",
      querystring: z.object({
        scope: z.nativeEnum(ApprovalPolicyScope),
        id: z.string().uuid()
      }),
      response: {
        200: z.object({
          grants: z.array(grantResponseSchema)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { grants, projectId } = await services.approvalGrantService.listGrants(
        policyType,
        req.query.scope,
        req.query.id,
        req.actor
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId,
        event: {
          type: EventType.APPROVAL_REQUEST_GRANT_LIST,
          metadata: {
            policyType,
            count: grants.length
          }
        }
      });

      return { grants };
    }
  });

  server.route({
    method: "GET",
    url: "/grants/:grantId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getApprovalGrant",
      description: "Get approval grant",
      params: GrantIdParams,
      response: {
        200: z.object({
          grant: grantResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { grant } = await services.approvalGrantService.getGrantById(req.params.grantId, req.actor);

      await services.auditLogRecorderService.record(req.actor, {
        projectId: grant.projectId,
        event: {
          type: EventType.APPROVAL_REQUEST_GRANT_GET,
          metadata: {
            policyType,
            grantId: grant.id,
            status: grant.status
          }
        }
      });

      return { grant };
    }
  });

  server.route({
    method: "POST",
    url: "/grants/:grantId/revoke",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "revokeApprovalGrant",
      description: "Revoke approval grant",
      params: GrantIdParams,
      body: z.object({
        revocationReason: z.string().optional()
      }),
      response: {
        200: z.object({
          grant: grantResponseSchema
        })
      }
    },
    onRequest: verifyAuth(requestAuthModes),
    handler: async (req) => {
      const { grant, request } = await services.approvalGrantService.revokeGrant(
        req.params.grantId,
        req.body,
        req.actor,
        policyType
      );

      await services.auditLogRecorderService.record(req.actor, {
        projectId: grant.projectId,
        event: (request &&
          (await services.approvalAccessService.buildAuditEvent({
            action: ApprovalAuditAction.GrantRevoked,
            request,
            grantId: grant.id,
            actorId: req.actor.id
          }))) || {
          type: EventType.APPROVAL_REQUEST_GRANT_REVOKE,
          metadata: {
            policyType,
            grantId: grant.id,
            revocationReason: req.body.revocationReason
          }
        }
      });

      if (request) {
        const telemetry = await services.approvalAccessService.buildTelemetryEvent({
          action: ApprovalAuditAction.GrantRevoked,
          request,
          distinctId: getTelemetryDistinctId(req)
        });
        if (telemetry) services.telemetry.record(req, telemetry);
      }

      return { grant };
    }
  });

  server.route({
    method: "POST",
    url: "/check-policy-match",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "checkApprovalPolicyMatch",
      description: "Check if a resource path matches any approval policy and if the user has an active grant",
      body: z.object({
        projectId: z.string().uuid(),
        inputs: inputsSchema
      }),
      response: {
        200: checkPolicyMatchResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await services.approvalAccessService.checkPolicyMatch(
        policyType,
        req.body as { projectId: string; inputs: unknown },
        req.actor
      );

      return result;
    }
  });
};

export const registerApprovalPolicyRouter = async (
  server: FastifyInstance,
  services: TApprovalPolicyRouterServices,
  { types, getRequestSubjectMetadata }: TApprovalPolicyRouterConfig
) => {
  for (const [type, routes] of Object.entries(types)) {
    const typeServer = withRoutePrefix(server, `/${type}`);
    if (routes.endpoints === "all") {
      registerApprovalPolicyEndpoints(
        typeServer,
        services,
        type as ApprovalPolicyType,
        getRequestSubjectMetadata,
        routes.config
      );
    } else {
      registerAutoApprovalEndpoints(typeServer, services, type as ApprovalPolicyType, routes.config);
    }
  }
};
