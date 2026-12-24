import { FastifyReply, FastifyRequest, HookHandlerDoneFunction } from "fastify";

import { InstanceAdminAccess } from "@app/domains/platform/instance-config-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";

import { verifyAuth } from "./verify-auth";

export const verifyInstanceAdmin =
  (authModes: AuthMode[]) =>
  <TReq extends FastifyRequest, TRes extends FastifyReply>(req: TReq, res: TRes, done: HookHandlerDoneFunction) => {
    verifyAuth(authModes)(req, res, () => {
      InstanceAdminAccess.of(req.actor?.principal).assertHeld();
      done();
    });
  };
