import { FastifyReply, FastifyRequest, HookHandlerDoneFunction } from "fastify";

import { InstanceAdminAccess } from "@app/domains/platform/instance-config-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";

import { verifyAuth } from "./verify-auth";

export const verifySuperAdmin = <TReq extends FastifyRequest, TRes extends FastifyReply>(
  req: TReq,
  _res: TRes,
  done: HookHandlerDoneFunction
) => {
  InstanceAdminAccess.of(req.actor?.principal).assertHeld();
  done();
};

// For a route only an instance admin may call, signed in with one of the given auth modes.
export const verifyInstanceAdmin =
  (authModes: AuthMode[]) =>
  <TReq extends FastifyRequest, TRes extends FastifyReply>(req: TReq, res: TRes, done: HookHandlerDoneFunction) => {
    verifyAuth(authModes)(req, res, () => {
      verifySuperAdmin(req, res, done);
    });
  };
