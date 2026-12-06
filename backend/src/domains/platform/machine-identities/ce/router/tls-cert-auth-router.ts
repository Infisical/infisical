import { z } from "zod";

import { IdentityAuthMethod, IdentityTlsCertAuthsSchema } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType, TAuditLogTrustedIp } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, TLS_CERT_AUTH } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { identityLoginLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { isValidAllowedSubjectAltNameEntry, parseAllowedSubjectAltNames } from "../models/tls-client-certificate";
import { readClientCertificateHeader } from "./client-certificate-header";
import { identityLoginAudit, loginClientOf } from "./helpers/identity-login-audit";
import { TMachineIdentitiesRouterDeps } from "./types";

const AUTH_METHOD = IdentityAuthMethod.TLS_CERT_AUTH;

const validateCommonNames = z
  .string()
  .min(1)
  .trim()
  .transform((el) =>
    el
      .split(",")
      .map((i) => i.trim())
      .join(",")
  );

const MAX_ALLOWED_SUBJECT_ALT_NAMES_LENGTH = 4096;

const validateSubjectAltNames = z
  .string()
  .trim()
  .min(1, "Subject alternative name entries cannot be empty")
  .array()
  .superRefine((entries, ctx) => {
    const invalidEntries = entries.filter((entry) => !isValidAllowedSubjectAltNameEntry(entry));

    if (invalidEntries.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid subject alternative name ${
          invalidEntries.length > 1 ? "entries" : "entry"
        }: ${invalidEntries.join(", ")}. Prefix non-DNS values with their type (e.g. "URI:spiffe://...", "IP:10.0.0.1", "EMAIL:svc@example.com").`
      });
    }

    if (JSON.stringify(entries).length > MAX_ALLOWED_SUBJECT_ALT_NAMES_LENGTH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Allowed subject alternative names must not exceed ${MAX_ALLOWED_SUBJECT_ALT_NAMES_LENGTH} characters in total.`
      });
    }
  });

const IdentityTlsCertAuthResponseSchema = IdentityTlsCertAuthsSchema.extend({
  allowedSubjectAltNames: z.string().array().nullable()
});

// The column holds the allow list as JSON text; the API has always answered it as an array.
const toTlsCertAuthResponse = <T extends { allowedSubjectAltNames?: string | null }>(auth: T) => ({
  ...auth,
  allowedSubjectAltNames: auth.allowedSubjectAltNames ? parseAllowedSubjectAltNames(auth.allowedSubjectAltNames) : null
});

const validateCaCertificate = (caCert: string) => {
  if (!caCert) return true;
  try {
    // eslint-disable-next-line no-new
    new crypto.nativeCrypto.X509Certificate(caCert);
    return true;
  } catch {
    return false;
  }
};

// Mounted at /api/v1/auth.
export const registerTlsCertAuthRouter = async (server: FastifyZodProvider, deps: TMachineIdentitiesRouterDeps) => {
  const { tlsCertAuthService, auditLogRecorderService, telemetry, loginTelemetry } = deps;
  const loginAudit = identityLoginAudit(deps);

  server.route({
    method: "POST",
    url: "/tls-cert-auth/login",
    config: {
      rateLimit: identityLoginLimit
    },
    schema: {
      hide: false,
      operationId: "loginWithTlsCertAuth",
      tags: [ApiDocsTags.TlsCertAuth],
      description: "Login with TLS Certificate Auth for machine identity",
      body: z.object({
        identityId: z.string().trim().describe(TLS_CERT_AUTH.LOGIN.identityId),
        organizationSlug: slugSchema().optional().describe(TLS_CERT_AUTH.LOGIN.organizationSlug)
      }),
      response: {
        200: z.object({
          accessToken: z.string(),
          expiresIn: z.coerce.number(),
          accessTokenMaxTTL: z.coerce.number(),
          tokenType: z.literal("Bearer")
        })
      }
    },
    preHandler: (req, reply) => server.identityLoginRateLimit(req, reply, req.body.identityId),
    handler: async (req) => {
      try {
        const clientCertificate = readClientCertificateHeader(req.headers);
        if (!clientCertificate) {
          throw new RuleViolationError({ message: "Missing TLS certificate in header" });
        }

        const { tlsCertAuth, accessToken, identityAccessToken, identity } = await tlsCertAuthService.login({
          ...req.body,
          clientCertificate,
          client: loginClientOf(req)
        });

        await loginAudit.succeeded(
          req,
          { identityId: identity.id, name: identity.name, orgId: identity.orgId },
          {
            type: EventType.LOGIN_IDENTITY_TLS_CERT_AUTH,
            metadata: {
              identityId: tlsCertAuth.identityId,
              identityAccessTokenId: identityAccessToken.id,
              identityTlsCertAuthId: tlsCertAuth.id
            }
          }
        );
        loginTelemetry.recordLogin({ identityId: identity.id, orgId: identity.orgId, authMethod: AUTH_METHOD });

        return {
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: tlsCertAuth.accessTokenTTL,
          accessTokenMaxTTL: tlsCertAuth.accessTokenMaxTTL
        };
      } catch (error) {
        await loginAudit.refused(req, error, (refused) => ({
          type: EventType.LOGIN_IDENTITY_TLS_CERT_AUTH_FAILED,
          metadata: refused
        }));
        throw error;
      }
    }
  });

  server.route({
    method: "POST",
    url: "/tls-cert-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "attachTlsCertAuth",
      tags: [ApiDocsTags.TlsCertAuth],
      description: "Attach TLS Certificate Auth configuration onto machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(TLS_CERT_AUTH.ATTACH.identityId)
      }),
      body: z
        .object({
          allowedCommonNames: validateCommonNames
            .optional()
            .nullable()
            .describe(TLS_CERT_AUTH.ATTACH.allowedCommonNames),
          allowedSubjectAltNames: validateSubjectAltNames
            .optional()
            .nullable()
            .describe(TLS_CERT_AUTH.ATTACH.allowedSubjectAltNames),
          caCertificate: z
            .string()
            .min(1)
            .max(10240)
            .refine(validateCaCertificate, "Invalid CA Certificate.")
            .describe(TLS_CERT_AUTH.ATTACH.caCertificate),
          verifyClientCertificateChain: z
            .boolean()
            .default(false)
            .describe(TLS_CERT_AUTH.ATTACH.verifyClientCertificateChain),
          bindAccessTokenToCertificate: z
            .boolean()
            .default(false)
            .describe(TLS_CERT_AUTH.ATTACH.bindAccessTokenToCertificate),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
            .describe(TLS_CERT_AUTH.ATTACH.accessTokenTrustedIps),
          accessTokenTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(TLS_CERT_AUTH.ATTACH.accessTokenTTL),
          accessTokenMaxTTL: z
            .number()
            .int()
            .min(1)
            .max(315360000)
            .default(2592000)
            .describe(TLS_CERT_AUTH.ATTACH.accessTokenMaxTTL),
          accessTokenNumUsesLimit: z
            .number()
            .int()
            .min(0)
            .default(0)
            .describe(TLS_CERT_AUTH.ATTACH.accessTokenNumUsesLimit)
        })
        .refine(
          (val) => val.accessTokenTTL <= val.accessTokenMaxTTL,
          "Access Token TTL cannot be greater than Access Token Max TTL."
        ),
      response: {
        200: z.object({
          identityTlsCertAuth: IdentityTlsCertAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityTlsCertAuth = await tlsCertAuthService.attach({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });
      const tlsCertAuthResponse = toTlsCertAuthResponse(identityTlsCertAuth);

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.ADD_IDENTITY_TLS_CERT_AUTH,
          metadata: {
            identityId: identityTlsCertAuth.identityId,
            allowedCommonNames: identityTlsCertAuth.allowedCommonNames,
            allowedSubjectAltNames: tlsCertAuthResponse.allowedSubjectAltNames,
            verifyClientCertificateChain: identityTlsCertAuth.verifyClientCertificateChain,
            bindAccessTokenToCertificate: identityTlsCertAuth.bindAccessTokenToCertificate,
            accessTokenTTL: identityTlsCertAuth.accessTokenTTL,
            accessTokenMaxTTL: identityTlsCertAuth.accessTokenMaxTTL,
            accessTokenTrustedIps: identityTlsCertAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
            accessTokenNumUsesLimit: identityTlsCertAuth.accessTokenNumUsesLimit
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodAttached,
        organizationId: identityTlsCertAuth.orgId,
        properties: {
          identityId: identityTlsCertAuth.identityId,
          orgId: identityTlsCertAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityTlsCertAuth: tlsCertAuthResponse };
    }
  });

  server.route({
    method: "PATCH",
    url: "/tls-cert-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateTlsCertAuth",
      tags: [ApiDocsTags.TlsCertAuth],
      description: "Update TLS Certificate Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(TLS_CERT_AUTH.UPDATE.identityId)
      }),
      body: z
        .object({
          caCertificate: z
            .string()
            .min(1)
            .max(10240)
            .refine(validateCaCertificate, "Invalid CA Certificate.")
            .optional()
            .describe(TLS_CERT_AUTH.UPDATE.caCertificate),
          verifyClientCertificateChain: z
            .boolean()
            .optional()
            .describe(TLS_CERT_AUTH.UPDATE.verifyClientCertificateChain),
          bindAccessTokenToCertificate: z
            .boolean()
            .optional()
            .describe(TLS_CERT_AUTH.UPDATE.bindAccessTokenToCertificate),
          allowedCommonNames: validateCommonNames
            .optional()
            .nullable()
            .describe(TLS_CERT_AUTH.UPDATE.allowedCommonNames),
          allowedSubjectAltNames: validateSubjectAltNames
            .optional()
            .nullable()
            .describe(TLS_CERT_AUTH.UPDATE.allowedSubjectAltNames),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .optional()
            .describe(TLS_CERT_AUTH.UPDATE.accessTokenTrustedIps),
          accessTokenTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .optional()
            .describe(TLS_CERT_AUTH.UPDATE.accessTokenTTL),
          accessTokenNumUsesLimit: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe(TLS_CERT_AUTH.UPDATE.accessTokenNumUsesLimit),
          accessTokenMaxTTL: z
            .number()
            .int()
            .max(315360000)
            .min(0)
            .optional()
            .describe(TLS_CERT_AUTH.UPDATE.accessTokenMaxTTL)
        })
        .refine(
          (val) => (val.accessTokenMaxTTL && val.accessTokenTTL ? val.accessTokenTTL <= val.accessTokenMaxTTL : true),
          "Access Token TTL cannot be greater than Access Token Max TTL."
        ),
      response: {
        200: z.object({
          identityTlsCertAuth: IdentityTlsCertAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityTlsCertAuth = await tlsCertAuthService.update({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });
      const tlsCertAuthResponse = toTlsCertAuthResponse(identityTlsCertAuth);

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_IDENTITY_TLS_CERT_AUTH,
          metadata: {
            identityId: identityTlsCertAuth.identityId,
            allowedCommonNames: identityTlsCertAuth.allowedCommonNames,
            allowedSubjectAltNames: tlsCertAuthResponse.allowedSubjectAltNames,
            verifyClientCertificateChain: identityTlsCertAuth.verifyClientCertificateChain,
            bindAccessTokenToCertificate: identityTlsCertAuth.bindAccessTokenToCertificate,
            accessTokenTTL: identityTlsCertAuth.accessTokenTTL,
            accessTokenMaxTTL: identityTlsCertAuth.accessTokenMaxTTL,
            accessTokenTrustedIps: identityTlsCertAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
            accessTokenNumUsesLimit: identityTlsCertAuth.accessTokenNumUsesLimit
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodUpdated,
        organizationId: identityTlsCertAuth.orgId,
        properties: {
          identityId: identityTlsCertAuth.identityId,
          orgId: identityTlsCertAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityTlsCertAuth: tlsCertAuthResponse };
    }
  });

  server.route({
    method: "GET",
    url: "/tls-cert-auth/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getTlsCertAuth",
      tags: [ApiDocsTags.TlsCertAuth],
      description: "Retrieve TLS Certificate Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(TLS_CERT_AUTH.RETRIEVE.identityId)
      }),
      response: {
        200: z.object({
          identityTlsCertAuth: IdentityTlsCertAuthResponseSchema.extend({
            caCertificate: z.string()
          })
        })
      }
    },
    handler: async (req) => {
      const identityTlsCertAuth = await tlsCertAuthService.get({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_IDENTITY_TLS_CERT_AUTH,
          metadata: {
            identityId: identityTlsCertAuth.identityId
          }
        }
      });
      return { identityTlsCertAuth: toTlsCertAuthResponse(identityTlsCertAuth) };
    }
  });

  server.route({
    method: "DELETE",
    url: "/tls-cert-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteTlsCertAuth",
      tags: [ApiDocsTags.TlsCertAuth],
      description: "Delete TLS Certificate Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(TLS_CERT_AUTH.REVOKE.identityId)
      }),
      response: {
        200: z.object({
          identityTlsCertAuth: IdentityTlsCertAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityTlsCertAuth = await tlsCertAuthService.revoke({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_IDENTITY_TLS_CERT_AUTH,
          metadata: {
            identityId: identityTlsCertAuth.identityId
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodRevoked,
        organizationId: identityTlsCertAuth.orgId,
        properties: {
          identityId: identityTlsCertAuth.identityId,
          orgId: identityTlsCertAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityTlsCertAuth: toTlsCertAuthResponse(identityTlsCertAuth) };
    }
  });
};
