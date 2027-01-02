import { requestContext } from "@fastify/request-context";
import fp from "fastify-plugin";

import { AuthMode } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { clearAssumedPrivilegesCookie } from "@app/server/lib/cookie";

export const injectAssumePrivilege = fp(async (server: FastifyZodProvider) => {
  server.addHook("onRequest", async (req, res) => {
    const assumeRoleCookie = req.cookies["infisical-project-assume-privileges"];
    try {
      if (req?.auth?.authMode === AuthMode.JWT && assumeRoleCookie) {
        const decodedToken = await server.services.assumePrivileges.verifyAssumePrivilegeToken(
          assumeRoleCookie,
          req.auth.tokenVersionId,
          req.auth.orgId
        );
        if (decodedToken) {
          requestContext.set(RequestContextKey.AssumedPrivilegeDetails, decodedToken);
        }
      }
    } catch (error) {
      req.log.error({ error }, "Failed to verify assume privilege token");
      clearAssumedPrivilegesCookie(res, getConfig().HTTPS_ENABLED);
    }
  });
});
