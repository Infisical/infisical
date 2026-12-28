import { z } from "zod";

import { UserActionsSchema, UsersSchema } from "@app/db/schemas";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { USERS } from "@app/lib/api-docs";
import { AuthMethod, AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, smtpRateLimit, userEngagementLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { TAccountDeletionService } from "../services/account-deletion/service";
import { TEmailChangeService } from "../services/email-change/service";
import { TSecretsActivationService } from "../services/secrets-activation/service";
import { TSignupService } from "../services/signup/service";
import { TUserActionService } from "../services/user-actions/service";
import { TUserEngagementService } from "../services/user-engagement/service";
import { TUserService } from "../services/users/service";

export type TUserAccountsRouterDeps = {
  userService: TUserService;
  userActionService: TUserActionService;
  accountDeletionService: TAccountDeletionService;
  // Project favorites live on the org membership row.
  membershipService: TMembershipService;
  emailChangeService: TEmailChangeService;
  signupService: TSignupService;
  secretsActivationService: TSecretsActivationService;
  userEngagementService: TUserEngagementService;
};

const SanitizedUserWithoutPasswordSchema = UsersSchema.omit({ hashedPassword: true });

const DeletionEligibilityOrgSchema = z.object({
  id: z.string().describe(USERS.GET_DELETION_ELIGIBILITY.organization.id),
  name: z.string().describe(USERS.GET_DELETION_ELIGIBILITY.organization.name)
});

// The account's own routes under /api/v1/user, mounted beside the legacy router that keeps `/remove-duplicate-accounts`.
export const registerUserRouter = async (
  server: FastifyZodProvider,
  { userService, membershipService }: Pick<TUserAccountsRouterDeps, "userService" | "membershipService">
) => {
  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit,
      skipOrgBlocklistCheck: true
    },
    schema: {
      operationId: "getCurrentUserV1",
      response: {
        200: z.object({
          user: SanitizedUserWithoutPasswordSchema.extend({
            encryptionVersion: z.number()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const user = await userService.getProfile(req.actor.id);
      return { user };
    }
  });

  server.route({
    method: "GET",
    url: "/duplicate-accounts",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getDuplicateUserAccounts",
      response: {
        200: z.object({
          users: SanitizedUserWithoutPasswordSchema.extend({
            isMyAccount: z.boolean(),
            organizations: z.object({ name: z.string(), slug: z.string() }).array()
          }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      if (req.auth.authMode === AuthMode.JWT && req.auth.user.email) {
        const users = await userService.listAccountsWithEmail({ userId: req.actor.id, email: req.auth.user.email });
        return { users };
      }
      return { users: [] };
    }
  });

  server.route({
    method: "GET",
    url: "/me/project-favorites",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getUserProjectFavorites",
      querystring: z.object({
        orgId: z.string().trim()
      }),
      response: {
        200: z.object({
          projectFavorites: z.string().array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const projectFavorites = await membershipService.getProjectFavorites({
        userId: req.actor.id,
        orgId: req.query.orgId
      });
      return { projectFavorites };
    }
  });

  server.route({
    method: "PUT",
    url: "/me/project-favorites",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateUserProjectFavorites",
      body: z.object({
        orgId: z.string().trim(),
        projectFavorites: z.string().array()
      })
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      return membershipService.setProjectFavorites({
        userId: req.actor.id,
        orgId: req.body.orgId,
        projectIds: req.body.projectFavorites
      });
    }
  });

  server.route({
    method: "GET",
    url: "/me/:username/groups",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listUserGroups",
      params: z.object({
        username: z.string().trim()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            slug: z.string(),
            orgId: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const groups = await userService.listUserGroups({ username: req.params.username, actor: req.actor });
      return groups.map((group) => group.toJSON());
    }
  });
};

// The profile, email change and deletion eligibility routes under /api/v2/users, beside the legacy router that keeps
// the account deletion itself.
export const registerUserV2Router = async (
  server: FastifyZodProvider,
  {
    userService,
    accountDeletionService,
    emailChangeService,
    signupService
  }: Pick<TUserAccountsRouterDeps, "userService" | "accountDeletionService" | "emailChangeService" | "signupService">
) => {
  server.route({
    method: "POST",
    url: "/me/emails/code",
    config: {
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => (req.body as { username?: string })?.username?.trim().substring(0, 100) || req.realIp
      })
    },
    schema: {
      operationId: "sendEmailVerificationCode",
      body: z.object({
        token: z.string().trim()
      }),
      response: {
        200: z.object({})
      }
    },
    handler: async (req) => {
      await signupService.sendEmailVerificationCode(req.body.token);
      return {};
    }
  });

  server.route({
    method: "GET",
    url: "/me/deletion-eligibility",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getMyDeletionEligibility",
      response: {
        200: z.object({
          deletionEligibility: z.object({
            canDelete: z.boolean().describe(USERS.GET_DELETION_ELIGIBILITY.canDelete),
            isOnlyServerAdmin: z.boolean().describe(USERS.GET_DELETION_ELIGIBILITY.isOnlyServerAdmin),
            lastMemberOrganizations: DeletionEligibilityOrgSchema.array().describe(
              USERS.GET_DELETION_ELIGIBILITY.lastMemberOrganizations
            ),
            lastAdminOrganizations: DeletionEligibilityOrgSchema.array().describe(
              USERS.GET_DELETION_ELIGIBILITY.lastAdminOrganizations
            )
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const deletionEligibility = await accountDeletionService.getEligibility(req.actor.id);
      return { deletionEligibility };
    }
  });

  server.route({
    method: "PATCH",
    url: "/me/name",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateUserName",
      body: z.object({
        firstName: z.string().trim(),
        lastName: z.string().trim()
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT, AuthMode.API_KEY]),
    handler: async (req) => {
      const user = await userService.rename({
        userId: req.actor.id,
        firstName: req.body.firstName,
        lastName: req.body.lastName
      });
      return { user: user.toJSON() };
    }
  });

  server.route({
    method: "PUT",
    url: "/me/auth-methods",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateUserAuthMethods",
      body: z.object({
        authMethods: z.nativeEnum(AuthMethod).array().min(1)
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT, AuthMode.API_KEY], { requireOrg: false }),
    handler: async (req) => {
      const user = await userService.changeAuthMethods({ userId: req.actor.id, authMethods: req.body.authMethods });
      return { user: user.toJSON() };
    }
  });

  server.route({
    method: "POST",
    url: "/me/email-change/otp",
    config: {
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => req.actor.id
      })
    },
    schema: {
      operationId: "requestEmailChangeOtp",
      body: z.object({
        newEmail: z.string().email().trim()
      }),
      response: {
        200: z.object({
          success: z.boolean(),
          message: z.string()
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      return emailChangeService.requestChange({ userId: req.actor.id, newEmail: req.body.newEmail });
    }
  });

  server.route({
    method: "POST",
    url: "/me/email-change/verify-current",
    config: {
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => req.actor.id
      })
    },
    schema: {
      operationId: "verifyCurrentEmailOtp",
      body: z.object({
        otpCode: z.string().trim().length(6)
      }),
      response: {
        200: z.object({
          success: z.boolean(),
          newEmail: z.string()
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      return emailChangeService.verifyCurrentEmail({ userId: req.actor.id, otpCode: req.body.otpCode });
    }
  });

  server.route({
    method: "PATCH",
    url: "/me/email",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateUserEmail",
      body: z.object({
        newEmail: z.string().email().trim(),
        otpCode: z.string().trim().length(6)
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const user = await emailChangeService.updateEmail({
        userId: req.actor.id,
        newEmail: req.body.newEmail,
        otpCode: req.body.otpCode
      });
      return { user: user.toJSON() };
    }
  });

  server.route({
    method: "GET",
    url: "/me",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getCurrentUser",
      description: "Retrieve the current user on the request",
      response: {
        200: z.object({
          user: z.object({
            id: z.string().uuid(),
            email: z.string().nullable().optional(),
            authMethods: z.string().array().nullable().optional(),
            superAdmin: z.boolean().default(false).nullable().optional(),
            firstName: z.string().nullable().optional(),
            lastName: z.string().nullable().optional(),
            isAccepted: z.boolean().default(false).nullable().optional(),
            isMfaEnabled: z.boolean().default(false).nullable().optional(),
            mfaMethods: z
              .string()
              .array()
              .nullable()
              .optional()
              .default(null)
              .describe(
                JSON.stringify({
                  deprecated: true,
                  description: "Deprecated: no longer used and always null. Use selectedMfaMethod instead."
                })
              ),
            devices: z.unknown().nullable().optional(),
            createdAt: z.date(),
            updatedAt: z.date(),
            isGhost: z.boolean().default(false),
            username: z.string(),
            isEmailVerified: z.boolean().default(false).nullable().optional(),
            consecutiveFailedMfaAttempts: z.number().default(0).nullable().optional(),
            isLocked: z.boolean().default(false).nullable().optional(),
            temporaryLockDateEnd: z.date().nullable().optional(),
            consecutiveFailedPasswordAttempts: z.number().default(0).nullable().optional(),
            selectedMfaMethod: z.string().nullable().optional(),
            isGitHubVerified: z.boolean().nullable().optional(),
            isGitLabVerified: z.boolean().nullable().optional(),
            isGoogleVerified: z.boolean().nullable().optional(),
            encryptedPrivateKey: z.string().nullable().optional(),
            iv: z.string().nullable().optional(),
            tag: z.string().nullable().optional(),
            salt: z.string().nullable().optional(),
            protectedKey: z.string().nullable().optional(),
            protectedKeyIV: z.string().nullable().optional(),
            protectedKeyTag: z.string().nullable().optional()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.API_KEY]),
    handler: async (req) => {
      const user = await userService.getProfile(req.actor.id);
      return { user };
    }
  });
};

// /api/v1/user-action
export const registerUserActionRouter = async (
  server: FastifyZodProvider,
  { userActionService }: Pick<TUserAccountsRouterDeps, "userActionService">
) => {
  server.route({
    url: "/",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createUserAction",
      body: z.object({
        action: z.string().trim()
      }),
      response: {
        200: z.object({
          message: z.string(),
          userAction: UserActionsSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const userAction = await userActionService.recordAction({ userId: req.actor.id, action: req.body.action });
      return { userAction: userAction.toJSON(), message: "Successfully recorded user action" };
    }
  });

  server.route({
    url: "/",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getUserAction",
      querystring: z.object({
        action: z.string().trim()
      }),
      response: {
        200: z.object({
          userAction: UserActionsSchema.optional().nullable()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const userAction = await userActionService.findAction({ userId: req.actor.id, action: req.query.action });
      // No record leaves the key out, as clients have always received it.
      return { userAction: userAction?.toJSON() };
    }
  });
};

// /api/v1/user-activation
export const registerUserActivationRouter = async (
  server: FastifyZodProvider,
  { secretsActivationService }: Pick<TUserAccountsRouterDeps, "secretsActivationService">
) => {
  server.route({
    url: "/secrets",
    method: "POST",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "checkSecretsActivation",
      response: {
        200: z.object({
          shouldShowActivation: z.boolean(),
          stage: z.enum(["FIRST_SECRET", "THREE_DAYS", "SEVEN_DAYS"]).nullable(),
          activation: z
            .object({
              firstSecretCreatedAt: z.date().nullable(),
              returnedAfterThreeDaysAt: z.date().nullable(),
              returnedAfterSevenDaysAt: z.date().nullable()
            })
            .nullable()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      return secretsActivationService.checkStatus({ actor: req.actor });
    }
  });
};

// /api/v1/user-engagement
export const registerUserEngagementRouter = async (
  server: FastifyZodProvider,
  { userEngagementService }: Pick<TUserAccountsRouterDeps, "userEngagementService">
) => {
  server.route({
    method: "POST",
    url: "/me/wish",
    config: {
      rateLimit: userEngagementLimit
    },
    schema: {
      operationId: "createUserWish",
      body: z.object({
        text: z.string().min(1)
      }),
      response: {
        200: z.object({})
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await userEngagementService.fileWish({ userId: req.actor.id, orgId: req.actor.orgId, text: req.body.text });
      return {};
    }
  });
};
