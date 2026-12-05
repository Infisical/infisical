import { z } from "zod";

import { AuthTokenSessionsSchema } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { authRateLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TSessionService } from "../services/sessions/service";

export type TSessionRouterDeps = {
  sessionService: TSessionService;
  // HTTPS_ENABLED: the session cookies are sent over HTTPS only.
  secureCookies: boolean;
};

// The cookies a signed-in browser holds. Cleared on logout, and jid also when a refresh fails, so a stale cookie
// doesn't send the browser into a login loop.
const SESSION_COOKIES = [
  { name: "jid", httpOnly: true, sameSite: "strict" },
  { name: "infisical-project-assume-privileges", httpOnly: true, sameSite: "strict" },
  { name: "aod", httpOnly: false, sameSite: "lax" }
] as const;

// /api/v1/auth: refresh, check and end a user's session.
export const registerAuthRouter = async (
  server: FastifyZodProvider,
  { sessionService, secureCookies }: TSessionRouterDeps
) => {
  server.route({
    url: "/logout",
    method: "POST",
    config: {
      rateLimit: authRateLimit,
      skipOrgBlocklistCheck: true
    },
    schema: {
      operationId: "logout",
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    handler: async (req, res) => {
      try {
        await sessionService.logout(req.cookies.jid);
      } catch (err) {
        // An expired or malformed refresh token still gets its cookies cleared below.
        req.log.warn(err, "Logout token validation failed; proceeding to clear cookies");
      }

      SESSION_COOKIES.forEach(({ name, httpOnly, sameSite }) => {
        void res.cookie(name, "", { httpOnly, path: "/api", sameSite, secure: secureCookies, maxAge: 0 });
      });

      return { message: "Successfully logged out" };
    }
  });

  server.route({
    method: "POST",
    url: "/checkAuth",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "checkAuth",
      response: {
        200: z.object({
          message: z.literal("Authenticated")
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: () => ({ message: "Authenticated" as const })
  });

  server.route({
    method: "POST",
    url: "/token",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "refreshAuthToken",
      response: {
        200: z.object({
          token: z.string(),
          refreshToken: z.string().optional(),
          organizationId: z.string().optional(),
          subOrganizationId: z.string().optional()
        })
      }
    },
    handler: async (req, res) => {
      let verified;
      let user;
      try {
        verified = await sessionService.verifyRefreshToken(req.cookies.jid);
        ({ user } = await sessionService.assertRefreshTokenAccess(verified.decodedToken));
      } catch (err) {
        void res.cookie("jid", "", {
          httpOnly: true,
          path: "/api",
          sameSite: "strict",
          secure: secureCookies,
          maxAge: 0
        });
        throw err;
      }

      const refreshed = await sessionService.refreshAccessToken({ ...verified, user });

      if (refreshed.refreshToken) {
        void res.setCookie("jid", refreshed.refreshToken, {
          httpOnly: true,
          path: "/api",
          sameSite: "strict",
          secure: secureCookies
        });
      }

      return refreshed;
    }
  });
};

// /api/v2/users/me/sessions: the signed-in devices of the user.
export const registerSessionV2Router = async (
  server: FastifyZodProvider,
  { sessionService }: Pick<TSessionRouterDeps, "sessionService">
) => {
  server.route({
    method: "GET",
    url: "/me/sessions",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listUserSessions",
      response: {
        200: AuthTokenSessionsSchema.array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const sessions = await sessionService.listSessions(req.actor.id);
      return sessions.map((session) => session.toJSON());
    }
  });

  server.route({
    method: "DELETE",
    url: "/me/sessions",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "revokeAllUserSessions",
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await sessionService.revokeAllSessions(req.actor.id);
      return {
        message: "Successfully revoked all sessions"
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/me/sessions/:sessionId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "revokeUserSession",
      params: z.object({
        sessionId: z.string().trim()
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await sessionService.revokeSession({ userId: req.actor.id, id: req.params.sessionId });
      return {
        message: "Successfully revoked session"
      };
    }
  });
};
