import { FastifyReply, FastifyRequest, HookHandlerDoneFunction } from "fastify";

import { InstanceAdminAccess } from "@app/domains/platform/instance-config-core/ce/module";

export const verifySuperAdmin = <TReq extends FastifyRequest, TRes extends FastifyReply>(
  req: TReq,
  _res: TRes,
  done: HookHandlerDoneFunction
) => {
  InstanceAdminAccess.of(req.actor?.principal).assertHeld();
  done();
};
