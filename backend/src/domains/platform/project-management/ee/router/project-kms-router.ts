import { z } from "zod";

import { EventType, TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import { KmsType } from "@app/domains/platform/kms-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TProjectEncryptionService } from "../services/encryption/service";
import { projectsEeAuditLog } from "./audit";

export type TProjectKmsRouterDeps = {
  projectEncryptionService: TProjectEncryptionService;
  auditLogRecorderService: TAuditLogRecorderService;
};

const KmsKeyResponseSchema = z.object({
  secretManagerKmsKey: z.object({
    id: z.string(),
    name: z.string(),
    isExternal: z.boolean()
  })
});

// Mounted at /api/v1/projects.
export const registerProjectKmsRouter = async (
  server: FastifyZodProvider,
  { projectEncryptionService, auditLogRecorderService }: TProjectKmsRouterDeps
) => {
  const auditLog = projectsEeAuditLog(auditLogRecorderService);
  server.route({
    method: "GET",
    url: "/:projectId/kms",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getProjectKmsKey",
      params: z.object({
        projectId: z.string().trim()
      }),
      response: {
        200: KmsKeyResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => projectEncryptionService.getKmsKey({ actor: req.actor, projectId: req.params.projectId })
  });

  server.route({
    method: "PATCH",
    url: "/:projectId/kms",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateProjectKmsKey",
      params: z.object({
        projectId: z.string().trim()
      }),
      body: z.object({
        kms: z.discriminatedUnion("type", [
          z.object({ type: z.literal(KmsType.Internal) }),
          z.object({ type: z.literal(KmsType.External), kmsId: z.string() })
        ])
      }),
      response: {
        200: KmsKeyResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { secretManagerKmsKey } = await projectEncryptionService.updateKmsKey({
        actor: req.actor,
        projectId: req.params.projectId,
        kms: req.body.kms
      });

      await auditLog.record(req, {
        type: EventType.UPDATE_PROJECT_KMS,
        projectId: req.params.projectId,
        metadata: { secretManagerKmsKey: { id: secretManagerKmsKey.id, name: secretManagerKmsKey.name } }
      });

      return { secretManagerKmsKey };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/kms/backup",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getProjectKmsBackup",
      params: z.object({
        projectId: z.string().trim()
      }),
      response: {
        200: z.object({
          secretManager: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const backup = await projectEncryptionService.getKmsBackup({
        actor: req.actor,
        projectId: req.params.projectId
      });

      await auditLog.record(req, {
        type: EventType.GET_PROJECT_KMS_BACKUP,
        projectId: req.params.projectId,
        metadata: {}
      });

      return backup;
    }
  });

  server.route({
    method: "POST",
    url: "/:projectId/kms/backup",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "loadProjectKmsBackup",
      params: z.object({
        projectId: z.string().trim()
      }),
      body: z.object({
        backup: z.string().min(1)
      }),
      response: {
        200: KmsKeyResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const backup = await projectEncryptionService.loadKmsBackup({
        actor: req.actor,
        projectId: req.params.projectId,
        backup: req.body.backup
      });

      await auditLog.record(req, {
        type: EventType.LOAD_PROJECT_KMS_BACKUP,
        projectId: req.params.projectId,
        metadata: {}
      });

      return backup;
    }
  });
};
