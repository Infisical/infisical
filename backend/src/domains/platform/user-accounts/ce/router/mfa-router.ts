import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { z } from "zod";

import { AuthenticationRefusedError, EntityNotFoundError } from "@app/domains/lib/errors";
import { AuthMode, MfaMethod } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { authRateLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { MfaSessionStatus, MfaStepUpResource } from "../models/mfa-session";
import { TMfaFactorService } from "../services/mfa-factors/service";
import { TMfaLockoutService } from "../services/mfa-lockout/service";
import { TMfaSessionService } from "../services/mfa-session/service";
import { TPasskeyService } from "../services/passkeys/service";
import { TUserService } from "../services/users/service";
import { ensureFactorEnrollmentStepUpMfa, ensureStepUpMfa, getStepUpSessionId, TStepUpDeps } from "./helpers/step-up";

export type TMfaRouterDeps = {
  mfaFactorService: TMfaFactorService;
  passkeyService: TPasskeyService;
  mfaLockoutService: TMfaLockoutService;
  mfaSessionService: TMfaSessionService;
  userService: TUserService;
  // SITE_URL: where the unlock link sends the user afterwards.
  siteUrl?: string;
};

const stepUpDeps = ({ mfaFactorService, mfaSessionService, userService }: TMfaRouterDeps): TStepUpDeps => ({
  mfaFactorService,
  mfaSessionService,
  userService
});

const RegistrationResponseSchema = z
  .object({
    id: z.string(),
    rawId: z.string(),
    response: z
      .object({
        clientDataJSON: z.string(),
        attestationObject: z.string()
      })
      .passthrough(),
    clientExtensionResults: z.record(z.unknown()).default({}),
    type: z.literal("public-key")
  })
  .passthrough();

// The MFA routes under /api/v1/user: the account unlock link, the authenticator app, recovery codes and passkeys.
export const registerUserMfaRouter = async (server: FastifyZodProvider, deps: TMfaRouterDeps) => {
  const { mfaFactorService, passkeyService, mfaLockoutService, siteUrl } = deps;
  const stepUp = stepUpDeps(deps);

  server.route({
    method: "GET",
    url: "/:userId/unlock",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "unlockUser",
      querystring: z.object({
        token: z.string().trim()
      }),
      params: z.object({
        userId: z.string()
      })
    },
    handler: async (req, res) => {
      try {
        await mfaLockoutService.unlockUser(req.params.userId, req.query.token);
      } catch (err) {
        logger.error(`User unlock failed for ${req.params.userId}`);
        logger.error(err);
      }
      return res.redirect(`${siteUrl}/login`);
    }
  });

  server.route({
    method: "GET",
    url: "/me/totp",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getUserTotpConfig",
      response: {
        200: z.object({
          isVerified: z.boolean()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      return mfaFactorService.getTotpConfig(req.actor.id);
    }
  });

  server.route({
    method: "DELETE",
    url: "/me/totp",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteUserTotpConfig",
      querystring: z.object({
        mfaSessionId: z.string().trim().optional()
      })
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await mfaFactorService.assertFactorRemovable(req.actor.id, MfaMethod.TOTP);
      await ensureStepUpMfa(stepUp, {
        userId: req.actor.id,
        orgId: req.actor.orgId,
        tokenVersionId: getStepUpSessionId(req),
        resourceId: MfaStepUpResource.MfaManagement,
        mfaSessionId: req.query.mfaSessionId,
        message: "MFA verification is required to remove your authenticator app",
        excludeMfaMethod: MfaMethod.TOTP
      });
      return mfaFactorService.deleteTotp(req.actor.id);
    }
  });

  server.route({
    method: "POST",
    url: "/me/totp/register",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "registerUserTotp",
      response: {
        200: z.object({
          otpUrl: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], {
      requireOrg: false
    }),
    handler: async (req) => {
      await ensureFactorEnrollmentStepUpMfa(stepUp, {
        userId: req.actor.id,
        tokenVersionId: getStepUpSessionId(req)
      });
      return mfaFactorService.registerTotp(req.actor.id);
    }
  });

  server.route({
    method: "POST",
    url: "/me/totp/verify",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "verifyUserTotpConfig",
      body: z.object({
        totp: z.string()
      }),
      response: {
        200: z.object({
          success: z.boolean()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], {
      requireOrg: false
    }),
    handler: async (req) => {
      await ensureFactorEnrollmentStepUpMfa(stepUp, {
        userId: req.actor.id,
        tokenVersionId: getStepUpSessionId(req)
      });
      return mfaFactorService.verifyTotpConfig({ userId: req.actor.id, totp: req.body.totp });
    }
  });

  server.route({
    method: "GET",
    url: "/me/mfa/recovery-codes",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getUserMfaRecoveryCodes",
      querystring: z.object({
        mfaSessionId: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          recoveryCodes: z.string().array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await ensureStepUpMfa(stepUp, {
        userId: req.actor.id,
        orgId: req.actor.orgId,
        tokenVersionId: getStepUpSessionId(req),
        resourceId: MfaStepUpResource.MfaManagement,
        mfaSessionId: req.query.mfaSessionId,
        message: "MFA verification is required to access recovery codes"
      });
      const recoveryCodes = await mfaFactorService.getRecoveryCodes(req.actor.id);
      return { recoveryCodes };
    }
  });

  server.route({
    method: "POST",
    url: "/me/mfa/recovery-codes",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "regenerateUserMfaRecoveryCodes",
      body: z
        .object({
          mfaSessionId: z.string().trim().optional()
        })
        .optional(),
      response: {
        200: z.object({
          recoveryCodes: z.string().array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await ensureStepUpMfa(stepUp, {
        userId: req.actor.id,
        orgId: req.actor.orgId,
        tokenVersionId: getStepUpSessionId(req),
        resourceId: MfaStepUpResource.MfaManagement,
        mfaSessionId: req.body?.mfaSessionId,
        message: "MFA verification is required to access recovery codes"
      });
      const recoveryCodes = await mfaFactorService.rotateRecoveryCodes({ userId: req.actor.id });
      return { recoveryCodes };
    }
  });

  server.route({
    method: "GET",
    url: "/me/webauthn",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getUserWebAuthnCredentials",
      response: {
        200: z.object({
          fipsEnabled: z.boolean(),
          credentials: z.array(
            z.object({
              id: z.string(),
              credentialId: z.string(),
              name: z.string().nullable().optional(),
              transports: z.array(z.string()).nullable().optional(),
              createdAt: z.date(),
              lastUsedAt: z.date().nullable().optional()
            })
          )
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      return passkeyService.list(req.actor.id);
    }
  });

  server.route({
    method: "POST",
    url: "/me/webauthn/register",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "generateWebAuthnRegistrationOptions",
      response: {
        200: z.any() // Returns PublicKeyCredentialCreationOptionsJSON from @simplewebauthn/server
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], {
      requireOrg: false
    }),
    handler: async (req) => {
      await ensureFactorEnrollmentStepUpMfa(stepUp, {
        userId: req.actor.id,
        tokenVersionId: getStepUpSessionId(req)
      });
      return passkeyService.generateRegistrationOptions(req.actor.id);
    }
  });

  server.route({
    method: "POST",
    url: "/me/webauthn/register/verify",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "verifyWebAuthnRegistration",
      body: z.object({
        registrationResponse: RegistrationResponseSchema,
        name: z.string().max(255).optional()
      }),
      response: {
        200: z.object({
          credentialId: z.string(),
          name: z.string().nullable().optional()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], {
      requireOrg: false
    }),
    handler: async (req) => {
      await ensureFactorEnrollmentStepUpMfa(stepUp, {
        userId: req.actor.id,
        tokenVersionId: getStepUpSessionId(req)
      });
      return passkeyService.verifyRegistration({
        userId: req.actor.id,
        registrationResponse: req.body.registrationResponse as RegistrationResponseJSON,
        name: req.body.name
      });
    }
  });

  server.route({
    method: "POST",
    url: "/me/webauthn/authenticate",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "generateWebAuthnAuthenticationOptions",
      response: {
        200: z.any() // Returns PublicKeyCredentialRequestOptionsJSON from @simplewebauthn/server
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      return passkeyService.generateAuthenticationOptions(req.actor.id);
    }
  });

  server.route({
    method: "POST",
    url: "/me/webauthn/authenticate/verify",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "verifyWebAuthnAuthentication",
      body: z.object({
        authenticationResponse: z
          .object({
            id: z.string(),
            rawId: z.string(),
            response: z
              .object({
                clientDataJSON: z.string(),
                authenticatorData: z.string(),
                signature: z.string()
              })
              .passthrough(),
            clientExtensionResults: z.record(z.unknown()).optional(),
            type: z.literal("public-key")
          })
          .passthrough()
      }),
      response: {
        200: z.object({
          verified: z.boolean(),
          credentialId: z.string(),
          sessionToken: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      return passkeyService.verifyAuthentication({
        userId: req.actor.id,
        authenticationResponse: req.body.authenticationResponse as AuthenticationResponseJSON
      });
    }
  });

  server.route({
    method: "PATCH",
    url: "/me/webauthn/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateWebAuthnCredential",
      params: z.object({
        id: z.string()
      }),
      body: z.object({
        name: z.string().max(255).optional()
      }),
      response: {
        200: z.object({
          id: z.string(),
          credentialId: z.string(),
          name: z.string().nullable().optional()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      return passkeyService.rename({ userId: req.actor.id, id: req.params.id, name: req.body.name });
    }
  });

  server.route({
    method: "DELETE",
    url: "/me/webauthn/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteWebAuthnCredential",
      params: z.object({
        id: z.string().uuid()
      }),
      querystring: z.object({
        mfaSessionId: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          success: z.boolean()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { credentials } = await passkeyService.list(req.actor.id);
      const credential = credentials.find((cred) => cred.id.toLowerCase() === req.params.id.toLowerCase());
      if (!credential) {
        throw new EntityNotFoundError({ message: "Credential not found" });
      }
      const isRemovingLastPasskey = credentials.length === 1;
      if (isRemovingLastPasskey) {
        await mfaFactorService.assertFactorRemovable(req.actor.id, MfaMethod.WEBAUTHN);
      }

      await ensureStepUpMfa(stepUp, {
        userId: req.actor.id,
        orgId: req.actor.orgId,
        tokenVersionId: getStepUpSessionId(req),
        resourceId: MfaStepUpResource.MfaManagement,
        mfaSessionId: req.query.mfaSessionId,
        message: "MFA verification is required to remove a passkey",
        excludeMfaMethod: isRemovingLastPasskey ? MfaMethod.WEBAUTHN : undefined
      });
      return passkeyService.remove({ userId: req.actor.id, id: credential.id });
    }
  });
};

// The MFA routes under /api/v2/users: the preferred method, enrolling a factor, and turning MFA on and off.
export const registerUserMfaV2Router = async (server: FastifyZodProvider, deps: TMfaRouterDeps) => {
  const { mfaFactorService, passkeyService, userService } = deps;
  const stepUp = stepUpDeps(deps);

  // Sets the preferred challenge method among already configured factors. Never enables or disables MFA and never
  // issues recovery codes.
  server.route({
    method: "PATCH",
    url: "/me/mfa",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateUserMfaMethod",
      body: z.object({
        selectedMfaMethod: z.nativeEnum(MfaMethod),
        mfaSessionId: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await ensureStepUpMfa(stepUp, {
        userId: req.actor.id,
        orgId: req.actor.orgId,
        tokenVersionId: getStepUpSessionId(req),
        resourceId: MfaStepUpResource.MfaManagement,
        mfaSessionId: req.body.mfaSessionId,
        message: "MFA verification is required to change your preferred two-factor method"
      });

      const user = await mfaFactorService.setSelectedMethod({
        userId: req.actor.id,
        selectedMfaMethod: req.body.selectedMfaMethod
      });

      return { user };
    }
  });

  // Reachable before MFA (requireOrg: false) so enforced-MFA onboarding can set up a factor at login; an account that
  // already has one must prove it first. Never mints recovery codes (only the MFA-gated activate and rotate routes do),
  // so a password-only session can't bootstrap them. Email isn't enrollable: it always works through the account email.
  // Enrolling proves the new factor, so the response carries a verified activation step-up for that factor and this
  // login session: the same session could otherwise pass activate's challenge with the factor it just enrolled, and the
  // proof only spares the user a second code (or a second passkey prompt).
  server.route({
    method: "POST",
    url: "/me/mfa/enroll",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "enrollUserMfa",
      body: z.discriminatedUnion("method", [
        z.object({
          method: z.literal(MfaMethod.TOTP),
          totp: z.string().trim()
        }),
        z.object({
          method: z.literal(MfaMethod.WEBAUTHN),
          registrationResponse: RegistrationResponseSchema,
          name: z.string().max(255).optional()
        })
      ]),
      response: {
        200: z.object({
          activationMfaSessionId: z.string()
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const tokenVersionId = getStepUpSessionId(req);
      await ensureFactorEnrollmentStepUpMfa(stepUp, {
        userId: req.actor.id,
        tokenVersionId
      });

      if (req.body.method === MfaMethod.TOTP) {
        await mfaFactorService.verifyTotpConfig({ userId: req.actor.id, totp: req.body.totp });
      } else {
        await passkeyService.verifyRegistration({
          userId: req.actor.id,
          registrationResponse: req.body.registrationResponse as RegistrationResponseJSON,
          name: req.body.name
        });
      }

      const activationMfaSessionId = await deps.mfaSessionService.issueVerifiedMfaSession({
        userId: req.actor.id,
        resourceId: MfaStepUpResource.MfaActivation,
        mfaMethod: req.body.method,
        initiatingTokenVersionId: tokenVersionId
      });

      return { activationMfaSessionId };
    }
  });

  // Recovery codes bypass any org-required MFA method at login, so a session that hasn't proven a second factor must
  // never mint them. An org-scoped token isn't enough: its org may not enforce MFA, which would let a password-only
  // attacker mint codes through the weaker org and replay them against a stricter one. So an isMfaVerified token
  // enables directly, anything else needs a step-up on the method being enabled first, which the activation proof
  // POST /me/mfa/enroll returns satisfies. Rotating codes goes through the step-up gated POST /me/mfa/recovery-codes.
  server.route({
    method: "POST",
    url: "/me/mfa/activate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "activateUserMfa",
      body: z.object({
        selectedMfaMethod: z.nativeEnum(MfaMethod).optional(),
        mfaSessionId: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema,
          recoveryCodes: z.string().array()
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      if (req.auth.authMode !== AuthMode.JWT) {
        throw new AuthenticationRefusedError({ message: "Invalid auth mode" });
      }

      const me = await userService.getProfile(req.actor.id);
      const selectedMfaMethod =
        req.body.selectedMfaMethod ?? (me.selectedMfaMethod as MfaMethod | null) ?? MfaMethod.EMAIL;

      if (!req.auth.isMfaVerified) {
        await ensureStepUpMfa(stepUp, {
          userId: req.actor.id,
          orgId: req.actor.orgId,
          tokenVersionId: getStepUpSessionId(req),
          resourceId: MfaStepUpResource.MfaActivation,
          mfaMethod: selectedMfaMethod,
          mfaSessionId: req.body.mfaSessionId,
          message: "MFA verification is required to enable two-factor authentication"
        });
      }

      const { user, recoveryCodes } = await mfaFactorService.activateMfa({
        userId: req.actor.id,
        selectedMfaMethod
      });

      return { user, recoveryCodes };
    }
  });

  // Disabling weakens account security, so it takes a fresh step-up challenge (the same as viewing recovery codes).
  // Enrolled factors are kept; the recovery code pool is wiped.
  server.route({
    method: "POST",
    url: "/me/mfa/deactivate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deactivateUserMfa",
      body: z
        .object({
          mfaSessionId: z.string().trim().optional()
        })
        .optional(),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      // Before the challenge, so a user in an MFA-enforcing org is refused cleanly instead of completing a challenge
      // only to be denied. deactivateMfa checks it again.
      await mfaFactorService.assertDisableAllowed(req.actor.id);

      await ensureStepUpMfa(stepUp, {
        userId: req.actor.id,
        orgId: req.actor.orgId,
        tokenVersionId: getStepUpSessionId(req),
        resourceId: MfaStepUpResource.MfaManagement,
        mfaSessionId: req.body?.mfaSessionId,
        message: "MFA verification is required to disable two-factor authentication"
      });

      const user = await mfaFactorService.deactivateMfa({ userId: req.actor.id });

      return { user };
    }
  });
};

// Org-less sessions are allowed because enrolling a factor at login is challenged before an org is selected. A session
// is already bound to its user and login session.
export const registerMfaSessionRouter = async (
  server: FastifyZodProvider,
  { mfaSessionService }: Pick<TMfaRouterDeps, "mfaSessionService">
) => {
  server.route({
    method: "POST",
    url: "/:mfaSessionId/verify",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "verifyMfaSession",
      description: "Verify MFA session",
      params: z.object({
        mfaSessionId: z.string().trim()
      }),
      body: z.object({
        mfaToken: z.string().trim(),
        mfaMethod: z.nativeEnum(MfaMethod)
      }),
      response: {
        200: z.object({
          success: z.boolean(),
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      if (req.auth.authMode !== AuthMode.JWT) {
        throw new AuthenticationRefusedError({ message: "MFA session verification requires a user session" });
      }

      return mfaSessionService.verifyMfaSession({
        mfaSessionId: req.params.mfaSessionId,
        userId: req.actor.id,
        tokenVersionId: req.auth.tokenVersionId,
        mfaToken: req.body.mfaToken,
        mfaMethod: req.body.mfaMethod
      });
    }
  });

  server.route({
    method: "GET",
    url: "/:mfaSessionId/status",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getMfaSessionStatus",
      description: "Get MFA session status",
      params: z.object({
        mfaSessionId: z.string().trim()
      }),
      response: {
        200: z.object({
          status: z.nativeEnum(MfaSessionStatus),
          mfaMethod: z.nativeEnum(MfaMethod)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      if (req.auth.authMode !== AuthMode.JWT) {
        throw new AuthenticationRefusedError({ message: "MFA session status requires a user session" });
      }

      return mfaSessionService.getMfaSessionStatus({
        mfaSessionId: req.params.mfaSessionId,
        userId: req.actor.id,
        tokenVersionId: req.auth.tokenVersionId
      });
    }
  });
};
