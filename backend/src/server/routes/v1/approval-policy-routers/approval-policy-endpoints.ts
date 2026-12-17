import { FastifyRequest } from "fastify";
import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { APPROVAL_POLICY_AUTO_APPROVAL } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { isUserSessionAuth } from "@app/server/plugins/auth/inject-identity";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import {
  ApprovalAuditAction,
  ApprovalPolicyScope,
  ApprovalPolicyType
} from "@app/services/approval-policy/approval-policy-enums";
import {
  TApprovalPolicyInputs,
  TCreatePolicyDTO,
  TCreateRequestDTO,
  TUpdatePolicyDTO
} from "@app/services/approval-policy/approval-policy-types";
import { getApprovalRequestSubjectMetadata } from "@app/services/approval-policy/approval-request-fns";
import {
  asAuditEvent,
  asAutoApprovalCatalog,
  asAutoApprovalOptions
} from "@app/services/approval-policy/approvals-legacy-shapes";
import { getAutoApprovalSummary } from "@app/services/approval-policy/auto-approval/auto-approval-fns";
import {
  AutoApprovalCatalogSchema,
  AutoApprovalSelectedSchema,
  AutoApprovalSiblingsSchema
} from "@app/services/approval-policy/auto-approval/auto-approval-schemas";
import { TAutoApprovalServiceFactory } from "@app/services/approval-policy/auto-approval/auto-approval-service";
import {
  CreateCertDeletionPolicySchema,
  UpdateCertDeletionPolicySchema
} from "@app/services/approval-policy/cert-deletion/cert-deletion-policy-schemas";
import {
  CreateCertRequestPolicySchema,
  UpdateCertRequestPolicySchema
} from "@app/services/approval-policy/cert-request/cert-request-policy-schemas";
import {
  CreateCertRevocationPolicySchema,
  UpdateCertRevocationPolicySchema
} from "@app/services/approval-policy/cert-revocation/cert-revocation-policy-schemas";
import {
  CreateCodeSigningPolicySchema,
  UpdateCodeSigningPolicySchema
} from "@app/services/approval-policy/code-signing/code-signing-policy-schemas";
import {
  CreatePamAccessPolicySchema,
  UpdatePamAccessPolicySchema
} from "@app/services/approval-policy/pam-access/pam-access-policy-schemas";
import { PostHogEventTypes, TPostHogEvent } from "@app/services/telemetry/telemetry-types";

type TCreatePolicySchema =
  | typeof CreatePamAccessPolicySchema
  | typeof CreateCertRequestPolicySchema
  | typeof CreateCertRevocationPolicySchema
  | typeof CreateCertDeletionPolicySchema
  | typeof CreateCodeSigningPolicySchema;
type TUpdatePolicySchema =
  | typeof UpdatePamAccessPolicySchema
  | typeof UpdateCertRequestPolicySchema
  | typeof UpdateCertRevocationPolicySchema
  | typeof UpdateCertDeletionPolicySchema
  | typeof UpdateCodeSigningPolicySchema;

const PKI_APPROVAL_POLICY_TYPES = new Set<ApprovalPolicyType>([
  ApprovalPolicyType.CertRequest,
  ApprovalPolicyType.CertRevocation,
  ApprovalPolicyType.CertDeletion,
  ApprovalPolicyType.CertCodeSigning
]);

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
  ) => ReturnType<TAutoApprovalServiceFactory["getCatalog"]>;
  listOptions: (
    query: TAutoApprovalOptionsQuery,
    actor: FastifyRequest["actor"]
  ) => ReturnType<TAutoApprovalServiceFactory["listOptions"]>;
};

const refineAutoApprovalScopeId = ({ scope, id }: { scope: ApprovalPolicyScope; id: string }, ctx: z.RefinementCtx) => {
  if (scope !== ApprovalPolicyScope.Project && !z.string().uuid().safeParse(id).success) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: `Invalid ${scope} ID` });
  }
};

// A type whose policies aren't on these endpoints (secret change) passes its own handlers, so its product
// service keeps deciding who may read the catalog and which checks it offers.
export const registerAutoApprovalEndpoints = ({
  server,
  policyType,
  scopeSchema = z.nativeEnum(ApprovalPolicyScope),
  handlers = {
    getCatalog: ({ scope, scopeId }, actor) =>
      asAutoApprovalCatalog(
        server.services.approvals.approvalPolicyService.getAutoApprovalCatalog(policyType, scope, scopeId, actor)
      ),
    listOptions: (query, actor) =>
      asAutoApprovalOptions(
        server.services.approvals.approvalPolicyService.listAutoApprovalOptions(policyType, query, actor)
      )
  }
}: {
  server: FastifyZodProvider;
  policyType: ApprovalPolicyType;
  scopeSchema?: z.ZodType<ApprovalPolicyScope>;
  handlers?: TAutoApprovalEndpointHandlers;
}) => {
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

export const registerApprovalPolicyEndpoints = ({
  server,
  policyType,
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
}: {
  server: FastifyZodProvider;
  policyType: ApprovalPolicyType;
  createPolicySchema: TCreatePolicySchema;
  updatePolicySchema: TUpdatePolicySchema;
  policyResponseSchema: z.ZodObject<z.ZodRawShape>;
  createRequestSchema?: z.ZodType<TCreateRequestDTO>;
  requestResponseSchema: z.ZodObject<z.ZodRawShape>;
  grantResponseSchema: z.ZodObject<z.ZodRawShape>;
  inputsSchema: z.ZodType<TApprovalPolicyInputs>;
  checkPolicyMatchResponseSchema: z.ZodObject<z.ZodRawShape>;
  // Whether callers may open an approval request directly. Policy types whose requests are
  // only ever created server-side, as part of the flow being gated, must leave this off.
  allowRequestCreation?: boolean;
  // Auth modes the request actions accept. Policy administration stays JWT-only regardless; a type
  // whose requests are raised and reviewed by delegated tokens widens this.
  requestAuthModes?: AuthMode[];
}) => {
  const sendTelemetry = async (event: TPostHogEvent) => {
    try {
      await server.services.telemetry.sendPostHogEvents(event);
    } catch (err) {
      logger.error(err, `Failed to send ${policyType} approval telemetry`);
    }
  };

  // Policies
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
      const { policy } = await server.services.approvals.approvalPolicyService.create(
        policyType,
        req.body as TCreatePolicyDTO,
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: policy.projectId,
        event: {
          type: EventType.APPROVAL_POLICY_CREATE,
          metadata: {
            policyType,
            name: policy.name
          }
        }
      });

      if (PKI_APPROVAL_POLICY_TYPES.has(policyType)) {
        await sendTelemetry({
          event: PostHogEventTypes.PkiApprovalPolicyCreated,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: {
            policyType,
            orgId: req.actor.orgId,
            projectId: policy.projectId
          }
        });
      }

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
      const { policies, projectId } = await server.services.approvals.approvalPolicyService.list(
        policyType,
        req.query.scope,
        req.query.id,
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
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
      const { policy } = await server.services.approvals.approvalPolicyService.getById(
        req.params.policyId,
        req.actor,
        policyType
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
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
      const { policy } = await server.services.approvals.approvalPolicyService.updateById(
        req.params.policyId,
        req.body as TUpdatePolicyDTO,
        req.actor,
        policyType
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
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

      if (PKI_APPROVAL_POLICY_TYPES.has(policyType)) {
        await sendTelemetry({
          event: PostHogEventTypes.PkiApprovalPolicyUpdated,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: {
            policyType,
            orgId: req.actor.orgId,
            projectId: policy.projectId
          }
        });
      }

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
      const { policyId, projectId } = await server.services.approvals.approvalPolicyService.deleteById(
        req.params.policyId,
        req.actor,
        policyType
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.APPROVAL_POLICY_DELETE,
          metadata: {
            policyType,
            policyId
          }
        }
      });

      if (PKI_APPROVAL_POLICY_TYPES.has(policyType)) {
        await sendTelemetry({
          event: PostHogEventTypes.PkiApprovalPolicyDeleted,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: {
            policyType,
            orgId: req.actor.orgId,
            projectId
          }
        });
      }

      return { policyId };
    }
  });

  if (allowRequestCreation) {
    registerAutoApprovalEndpoints({ server, policyType });
  }

  // Requests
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
      const { requests, projectId } = await server.services.approvals.approvalRequestService.listRequests(
        policyType,
        req.query.scope,
        req.query.id,
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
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
          throw new BadRequestError({ message: "Unsupported auth mode for approval requests." });
        }

        const { request, grantId } = await server.services.approvals.approvalRequestService.createRequest(
          policyType,
          {
            requesterName,
            requesterEmail,
            machineIdentityId,
            ...req.body
          },
          req.actor
        );

        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId: request.projectId,
          event: asAuditEvent(
            await server.services.approvals.approvalAccessService.buildAuditEvent({
              action: ApprovalAuditAction.RequestCreated,
              request,
              actorId: req.actor.id
            })
          ) ?? {
            type: EventType.APPROVAL_REQUEST_CREATE,
            metadata: {
              policyType: request.type,
              approvalRequestId: request.id,
              requesterName: request.requesterName,
              requesterEmail: request.requesterEmail,
              justification: req.body.justification || undefined,
              requestDuration: req.body.requestDuration || "infinite",
              ...getApprovalRequestSubjectMetadata(request)
            }
          }
        });

        const autoApprovalSummary = request.autoApprovedAt
          ? getAutoApprovalSummary(request.autoApprovalEvidence)
          : null;
        if (autoApprovalSummary) {
          await server.services.auditLog.createAuditLog({
            ...req.auditLogInfo,
            actor: { type: ActorType.PLATFORM, metadata: {} },
            orgId: req.actor.orgId,
            projectId: request.projectId,
            event: asAuditEvent(
              await server.services.approvals.approvalAccessService.buildAuditEvent({
                action: ApprovalAuditAction.RequestAutoApproved,
                request,
                grantId,
                actorId: req.actor.id
              })
            ) ?? {
              type: EventType.APPROVAL_REQUEST_AUTO_APPROVE,
              metadata: {
                policyType: request.type,
                approvalRequestId: request.id,
                requesterName: request.requesterName,
                requesterEmail: request.requesterEmail,
                ...autoApprovalSummary,
                ...getApprovalRequestSubjectMetadata(request)
              }
            }
          });
        }

        if (PKI_APPROVAL_POLICY_TYPES.has(policyType)) {
          await sendTelemetry({
            event: PostHogEventTypes.PkiApprovalRequestCreated,
            distinctId: getTelemetryDistinctId(req),
            organizationId: req.actor.orgId,
            properties: {
              policyType,
              orgId: req.actor.orgId,
              projectId: request.projectId
            }
          });
        }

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
      params: z.object({
        requestId: z.string().uuid()
      }),
      response: {
        200: z.object({
          request: requestResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { request } = await server.services.approvals.approvalRequestService.getRequestById(
        req.params.requestId,
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: request.projectId,
        event: {
          type: EventType.APPROVAL_REQUEST_GET,
          metadata: {
            policyType: request.type,
            approvalRequestId: request.id,
            requesterName: request.requesterName,
            requesterEmail: request.requesterEmail,
            status: request.status,
            ...getApprovalRequestSubjectMetadata(request)
          }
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
      params: z.object({
        requestId: z.string().uuid()
      }),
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
      const { request } = await server.services.approvals.approvalDecisionService.approveRequest(
        req.params.requestId,
        req.body,
        req.actor,
        policyType
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: request.projectId,
        event: asAuditEvent(
          await server.services.approvals.approvalAccessService.buildAuditEvent({
            action: ApprovalAuditAction.RequestReviewed,
            request,
            actorId: req.actor.id,
            comment: req.body.comment
          })
        ) ?? {
          type: EventType.APPROVAL_REQUEST_APPROVE,
          metadata: {
            policyType: request.type,
            approvalRequestId: request.id,
            requesterName: request.requesterName,
            requesterEmail: request.requesterEmail,
            comment: req.body.comment,
            ...getApprovalRequestSubjectMetadata(request)
          }
        }
      });

      const telemetry = await server.services.approvals.approvalAccessService.buildTelemetryEvent({
        action: ApprovalAuditAction.RequestReviewed,
        request,
        distinctId: getTelemetryDistinctId(req),
        decision: "approved"
      });
      if (telemetry) await sendTelemetry({ ...telemetry, distinctId: getTelemetryDistinctId(req) } as TPostHogEvent);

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
      params: z.object({
        requestId: z.string().uuid()
      }),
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
      const { request, bypassMetadata } = await server.services.approvals.approvalDecisionService.approveRequest(
        req.params.requestId,
        req.body,
        req.actor,
        policyType
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: request.projectId,
        event: asAuditEvent(
          await server.services.approvals.approvalAccessService.buildAuditEvent({
            action: ApprovalAuditAction.RequestBypassed,
            request,
            grantId: bypassMetadata?.grantId,
            actorId: req.actor.id,
            bypassReason: req.body.bypassReason
          })
        ) ?? {
          type: EventType.APPROVAL_REQUEST_APPROVE,
          metadata: {
            policyType: request.type,
            approvalRequestId: request.id,
            requesterName: request.requesterName,
            requesterEmail: request.requesterEmail,
            comment: req.body.bypassReason,
            ...getApprovalRequestSubjectMetadata(request)
          }
        }
      });

      const telemetry = await server.services.approvals.approvalAccessService.buildTelemetryEvent({
        action: ApprovalAuditAction.RequestBypassed,
        request,
        distinctId: getTelemetryDistinctId(req),
        decision: "approved"
      });
      if (telemetry) await sendTelemetry({ ...telemetry, distinctId: getTelemetryDistinctId(req) } as TPostHogEvent);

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
      params: z.object({
        requestId: z.string().uuid()
      }),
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
      const { request } = await server.services.approvals.approvalDecisionService.rejectRequest(
        req.params.requestId,
        req.body,
        req.actor,
        policyType
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: request.projectId,
        event: asAuditEvent(
          await server.services.approvals.approvalAccessService.buildAuditEvent({
            action: ApprovalAuditAction.RequestReviewed,
            request,
            actorId: req.actor.id,
            comment: req.body.comment
          })
        ) ?? {
          type: EventType.APPROVAL_REQUEST_REJECT,
          metadata: {
            policyType: request.type,
            approvalRequestId: request.id,
            requesterName: request.requesterName,
            requesterEmail: request.requesterEmail,
            comment: req.body.comment,
            ...getApprovalRequestSubjectMetadata(request)
          }
        }
      });

      const telemetry = await server.services.approvals.approvalAccessService.buildTelemetryEvent({
        action: ApprovalAuditAction.RequestReviewed,
        request,
        distinctId: getTelemetryDistinctId(req),
        decision: "rejected"
      });
      if (telemetry) await sendTelemetry({ ...telemetry, distinctId: getTelemetryDistinctId(req) } as TPostHogEvent);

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
      params: z.object({
        requestId: z.string().uuid()
      }),
      response: {
        200: z.object({
          request: requestResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { request } = await server.services.approvals.approvalRequestService.cancelRequest(
        req.params.requestId,
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: request.projectId,
        event: {
          type: EventType.APPROVAL_REQUEST_CANCEL,
          metadata: {
            policyType: request.type,
            approvalRequestId: request.id,
            requesterName: request.requesterName,
            requesterEmail: request.requesterEmail,
            ...getApprovalRequestSubjectMetadata(request)
          }
        }
      });

      return { request };
    }
  });

  // Grants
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
      const { grants, projectId } = await server.services.approvals.approvalGrantService.listGrants(
        policyType,
        req.query.scope,
        req.query.id,
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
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
      params: z.object({
        grantId: z.string().uuid()
      }),
      response: {
        200: z.object({
          grant: grantResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { grant } = await server.services.approvals.approvalGrantService.getGrantById(
        req.params.grantId,
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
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
      params: z.object({
        grantId: z.string().uuid()
      }),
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
      const { grant, request } = await server.services.approvals.approvalGrantService.revokeGrant(
        req.params.grantId,
        req.body,
        req.actor,
        policyType
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: grant.projectId,
        event: (request &&
          asAuditEvent(
            await server.services.approvals.approvalAccessService.buildAuditEvent({
              action: ApprovalAuditAction.GrantRevoked,
              request,
              grantId: grant.id,
              actorId: req.actor.id
            })
          )) || {
          type: EventType.APPROVAL_REQUEST_GRANT_REVOKE,
          metadata: {
            policyType,
            grantId: grant.id,
            revocationReason: req.body.revocationReason
          }
        }
      });

      if (request) {
        const telemetry = await server.services.approvals.approvalAccessService.buildTelemetryEvent({
          action: ApprovalAuditAction.GrantRevoked,
          request,
          distinctId: getTelemetryDistinctId(req)
        });
        if (telemetry) await sendTelemetry({ ...telemetry, distinctId: getTelemetryDistinctId(req) } as TPostHogEvent);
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
      const result = await server.services.approvals.approvalAccessService.checkPolicyMatch(
        policyType,
        req.body,
        req.actor
      );

      return result;
    }
  });
};
