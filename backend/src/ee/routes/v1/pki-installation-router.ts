import { z } from "zod";

import { PkiCertificateInstallationsSchema } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { PkiKeystorePasswordChange } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { ApiDocsTags } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { openApiHidden } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

const SanitizedPkiInstallationSchema = PkiCertificateInstallationsSchema.omit({ encryptedCredentials: true }).extend({
  hasKeystorePassword: z.boolean().describe("Whether a keystore password is saved for this installation")
});

export const registerPkiInstallationRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      tags: [ApiDocsTags.PkiInstallations],
      operationId: "listPkiInstallations",
      description: "List PKI certificate installations",
      querystring: z.object({
        projectId: z.string().trim().max(36).optional().describe(openApiHidden()),
        discoveryId: z.string().uuid().optional().describe("Filter by discovery configuration ID"),
        certificateId: z.string().uuid().optional().describe("Filter by certificate ID"),
        offset: z.coerce.number().min(0).optional().default(0).describe("Pagination offset"),
        limit: z.coerce.number().min(1).max(100).optional().default(25).describe("Pagination limit"),
        search: z.string().optional().describe("Search filter for name, hostname, or IP address")
      }),
      response: {
        200: z.object({
          installations: z.array(
            SanitizedPkiInstallationSchema.extend({
              certificatesCount: z.number().optional(),
              certificateNames: z
                .array(z.string())
                .describe(
                  "Common names of up to 10 certificates at the installation, most recently seen first. certificatesCount has the total."
                ),
              primaryCertName: z.string().nullable().optional(),
              discoveryName: z.string().nullable().optional()
            })
          ),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const projectId = req.internalCertManagerProjectId;
      const { installations, totalCount } = await server.services.pkiInstallation.listInstallations({
        projectId,
        discoveryId: req.query.discoveryId,
        certificateId: req.query.certificateId,
        offset: req.query.offset,
        limit: req.query.limit,
        search: req.query.search,
        actor: req.actor
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_PKI_INSTALLATIONS,
          metadata: {
            count: totalCount
          }
        }
      });

      return { installations, totalCount };
    }
  });

  server.route({
    method: "GET",
    url: "/:installationId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      tags: [ApiDocsTags.PkiInstallations],
      operationId: "getPkiInstallation",
      description: "Get a PKI certificate installation by ID with linked certificates",
      params: z.object({
        installationId: z.string().uuid().describe("The ID of the installation")
      }),
      response: {
        200: SanitizedPkiInstallationSchema.extend({
          discoveryName: z.string().nullable().optional(),
          connection: z.object({ id: z.string().uuid(), name: z.string() }).nullable().optional(),
          certificates: z
            .array(
              z.object({
                certificateId: z.string().uuid(),
                firstSeenAt: z.date(),
                lastSeenAt: z.date(),
                commonName: z.string().nullable().optional(),
                serialNumber: z.string().nullable().optional(),
                notBefore: z.date().nullable().optional(),
                notAfter: z.date().nullable().optional(),
                status: z.string().nullable().optional(),
                deletedAt: z.date().nullable().optional(),
                friendlyName: z.string().nullable().optional(),
                fingerprintSha256: z.string().nullable().optional(),
                subjectOrganization: z.string().nullable().optional(),
                subjectOrganizationalUnit: z.string().nullable().optional(),
                subjectCountry: z.string().nullable().optional(),
                subjectState: z.string().nullable().optional(),
                subjectLocality: z.string().nullable().optional()
              })
            )
            .optional()
        })
      }
    },
    handler: async (req) => {
      const installation = await server.services.pkiInstallation.getInstallation({
        installationId: req.params.installationId,
        actor: req.actor
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: installation.projectId,
        event: {
          type: EventType.GET_PKI_INSTALLATION,
          metadata: {
            installationId: installation.id,
            name: installation.name ?? undefined
          }
        }
      });

      return installation;
    }
  });

  server.route({
    method: "GET",
    url: "/:installationId/rescan-state",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      tags: [ApiDocsTags.PkiInstallations],
      operationId: "getPkiInstallationRescanState",
      description:
        "Get whether a rescan of a PKI certificate installation is waiting or running, to follow the rescan that setting its password starts. Not recorded in the audit log, because it is meant to be polled and returns nothing about the installation's certificates.",
      params: z.object({
        installationId: z.string().uuid().describe("The ID of the installation")
      }),
      response: {
        200: z.object({
          isRescanInFlight: z
            .boolean()
            .describe(
              "Whether any rescan of this installation is waiting or running. Once false, reading the installation returns the last rescan's result. Scans of a discovery job don't count."
            ),
          lastCheckedAt: z
            .string()
            .nullable()
            .describe(
              "When a scan or rescan last checked the installation, or null when none has. If it is the same after a rescan as before it, the rescan stopped before it saved a result."
            )
        })
      }
    },
    handler: async (req) =>
      server.services.pkiInstallation.getRescanState({
        installationId: req.params.installationId,
        actor: req.actor
      })
  });

  server.route({
    method: "PATCH",
    url: "/:installationId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      tags: [ApiDocsTags.PkiInstallations],
      operationId: "updatePkiInstallation",
      description: "Update a PKI certificate installation",
      params: z.object({
        installationId: z.string().uuid().describe("The ID of the installation")
      }),
      body: z.object({
        name: z.string().max(255).optional().describe("Name of the installation"),
        keystorePassword: z
          .string()
          .min(1)
          .max(1024)
          .nullable()
          .optional()
          .describe(
            "Password of the keystore at this installation. It is never returned. Setting it rescans the file. Send null to clear it."
          )
      }),
      response: {
        200: SanitizedPkiInstallationSchema.extend({
          isRescanQueued: z
            .boolean()
            .optional()
            .describe(
              "Whether the rescan that setting a password starts was queued. Only returned when a password is set. When false, the password is saved but the file isn't rescanned."
            )
        })
      }
    },
    handler: async (req) => {
      const installation = await server.services.pkiInstallation.updateInstallation({
        installationId: req.params.installationId,
        name: req.body.name,
        keystorePassword: req.body.keystorePassword,
        actor: req.actor
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: installation.projectId,
        event: {
          type: EventType.UPDATE_PKI_INSTALLATION,
          metadata: {
            installationId: installation.id,
            name: installation.name ?? undefined,
            ...(req.body.keystorePassword !== undefined && {
              keystorePasswordChange:
                req.body.keystorePassword === null ? PkiKeystorePasswordChange.Cleared : PkiKeystorePasswordChange.Set
            })
          }
        }
      });

      return installation;
    }
  });

  server.route({
    method: "DELETE",
    url: "/:installationId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      tags: [ApiDocsTags.PkiInstallations],
      operationId: "deletePkiInstallation",
      description: "Delete a PKI certificate installation",
      params: z.object({
        installationId: z.string().uuid().describe("The ID of the installation")
      }),
      response: {
        200: SanitizedPkiInstallationSchema
      }
    },
    handler: async (req) => {
      const installation = await server.services.pkiInstallation.deleteInstallation({
        installationId: req.params.installationId,
        actor: req.actor
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: installation.projectId,
        event: {
          type: EventType.DELETE_PKI_INSTALLATION,
          metadata: {
            installationId: installation.id,
            name: installation.name ?? null
          }
        }
      });

      return installation;
    }
  });
};
