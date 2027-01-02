import { FastifyReply, FastifyRequest, LogController } from "fastify";

const STATUS_PROBE_ROUTE = "/api/status";

const isHealthyStatusProbe = (request: FastifyRequest, reply: FastifyReply) =>
  request.routeOptions.url === STATUS_PROBE_ROUTE && reply.statusCode < 400;

const requestSummary = (request: FastifyRequest, reply: FastifyReply) => ({
  req: request,
  res: reply,
  responseTime: Math.round(reply.elapsedTime),
  // Auth can succeed and the request still be refused before the actor is built.
  orgId: request.actor?.orgId ?? request.auth?.orgId,
  actorId: request.actor?.id,
  actorType: request.actor?.type ?? request.auth?.actorType,
  rateLimitMessage: request.rateLimitMessage
});

// Writes one line per request, when it ends, because log volume is billed.
export class RequestLogController extends LogController {
  // eslint-disable-next-line class-methods-use-this
  override incomingRequest(request: FastifyRequest, reply: FastifyReply) {
    // Fastify reports completion on "finish", which never fires when the connection drops first.
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) {
        request.log.info(requestSummary(request, reply), "request closed before completing");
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
