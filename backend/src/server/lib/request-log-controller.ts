import { FastifyReply, FastifyRequest, LogController } from "fastify";

import { ActorType } from "@app/lib/auth/actor-types";

const STATUS_PROBE_ROUTE = "/api/status";

const isHealthyStatusProbe = (request: FastifyRequest, reply: FastifyReply) =>
  request.routeOptions.url === STATUS_PROBE_ROUTE && reply.statusCode < 400;

const requestSummary = (request: FastifyRequest, reply: FastifyReply) => ({
  req: request,
  res: reply,
  responseTime: Math.round(reply.elapsedTime),
  // Auth can succeed and the request still be refused before the actor is built.
  orgId: request.actor?.orgId ?? request.auth?.orgId ?? request.loginIdentity?.orgId,
  actorId: request.actor?.id ?? request.loginIdentity?.identityId,
  actorType: request.actor?.type ?? request.auth?.actorType ?? (request.loginIdentity && ActorType.IDENTITY),
  rateLimitMessage: request.rateLimitMessage
});

// Writes one line per request, when it ends, because log volume is billed.
export class RequestLogController extends LogController {
  // eslint-disable-next-line class-methods-use-this
  override incomingRequest(request: FastifyRequest, reply: FastifyReply) {
    // Fastify reports completion on "finish", which never fires when the connection drops first.
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) {
        // Fastify's status is 200 until a response is sent, which would count the request as a success.
        const sentResponse = reply.raw.headersSent ? reply : undefined;
        request.log.info({ ...requestSummary(request, reply), res: sentResponse }, "request closed before completing");
      }
    });
  }

  // eslint-disable-next-line class-methods-use-this
  override requestCompleted(error: Error | null | undefined, request: FastifyRequest, reply: FastifyReply) {
    if (error) {
      reply.log.error({ ...requestSummary(request, reply), err: error }, "request errored");
      return;
    }
    if (isHealthyStatusProbe(request, reply)) return;

    reply.log.info(requestSummary(request, reply), "request completed");
  }
}
