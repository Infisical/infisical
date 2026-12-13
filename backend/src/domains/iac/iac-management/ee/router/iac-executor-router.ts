import { FastifyRequest } from "fastify";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { IAC_PLAN_MAX_BYTES } from "../models/iac-plan-document";
import { IacRunJobType } from "../models/iac-run-job";
import { IAC_STATE_MAX_BYTES } from "../models/iac-state-document";
import { IacVariableCategory } from "../models/iac-variable";
import { IacEngine } from "../models/iac-workspace";
import { toIacVcsEvent } from "./github-webhook-event";
import { TIacRouterServices } from "./types";

// Not the Authorization header: the auth plugin reads that as an Infisical token and refuses anything else.
export const IAC_JOB_TOKEN_HEADER = "x-infisical-iac-job-token";

// Under the 60 seconds most proxies allow an idle request.
const CLAIM_WAIT_MS = 25_000;
const CLAIM_POLL_MS = 1_000;
const LOG_CHUNK_LIMIT_BYTES = 256 * 1024;
const WEBHOOK_BODY_LIMIT_BYTES = 25 * 1024 * 1024;
// Base64 of a plan file and its JSON, each allowed up to the limit.
const PLAN_BODY_LIMIT_BYTES = Math.ceil((IAC_PLAN_MAX_BYTES * 4) / 3) + 1024 * 1024;

const jobToken = (req: FastifyRequest): string => {
  const token = req.headers[IAC_JOB_TOKEN_HEADER];
  if (typeof token !== "string" || !token) throw new AuthenticationRefusedError({ message: "Missing job token" });
  return token;
};

const JobSpecSchema = z.object({
  jobId: z.string(),
  runId: z.string(),
  projectId: z.string(),
  type: z.nativeEnum(IacRunJobType),
  isSpeculative: z.boolean(),
  isDestroy: z.boolean(),
  engine: z.nativeEnum(IacEngine),
  engineVersion: z.string(),
  customImage: z.string().nullable(),
  customCommand: z.string().nullable(),
  workingDirectory: z.string(),
  leaseSeconds: z.number()
});

const Base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, "Must be base64");

// Routes under /api/v1/iac/executor. `/jobs/claim` is called by a gateway with its own credentials; everything under
// `/job` is called from inside a run with that job's token and reaches nothing but that job.
export const registerIacExecutorRouter = async (server: FastifyZodProvider, services: TIacRouterServices) => {
  // The body is read before a handler runs, so a large upload is refused here unless a running job sends it.
  const refuseBodyWithoutJob = async (req: FastifyRequest) => {
    await services.iacExecutorService.assertActiveJob(jobToken(req));
  };

  server.route({
    method: "POST",
    url: "/jobs/claim",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "claimIacJob",
      response: { 200: z.object({ job: z.object({ token: z.string(), spec: JobSpecSchema }).nullable() }) }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.GATEWAY_ACCESS_TOKEN]),
    handler: async (req) => {
      const scope = await services.iacIntegrations.resolveExecutorScope(req.actor);
      const deadline = Date.now() + CLAIM_WAIT_MS;
      let isClosed = false;
      req.raw.once("close", () => {
        isClosed = true;
      });
      /* eslint-disable no-await-in-loop -- a long poll: one attempt per interval until a job appears */
      while (!isClosed) {
        const job = await services.iacIntegrations.claimJob(scope);
        if (job) return { job };
        if (Date.now() + CLAIM_POLL_MS >= deadline) break;
        await delay(CLAIM_POLL_MS);
      }
      /* eslint-enable no-await-in-loop */
      return { job: null };
    }
  });

  server.route({
    method: "POST",
    url: "/job/heartbeat",
    config: { rateLimit: writeLimit },
    schema: { operationId: "heartbeatIacJob", response: { 200: z.object({ cancelRequested: z.boolean() }) } },
    handler: async (req) => services.iacExecutorService.heartbeat(jobToken(req))
  });

  server.route({
    method: "GET",
    url: "/job/source",
    config: { rateLimit: readLimit },
    schema: { operationId: "downloadIacJobSource" },
    handler: async (req, reply) => {
      const archive = await services.iacIntegrations.downloadSource(jobToken(req));
      return reply.header("Content-Type", "application/gzip").send(archive);
    }
  });

  server.route({
    method: "GET",
    url: "/job/variables",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "listIacJobVariables",
      response: {
        200: z.object({
          variables: z
            .object({
              key: z.string(),
              value: z.string(),
              category: z.nativeEnum(IacVariableCategory),
              isSensitive: z.boolean(),
              isHcl: z.boolean()
            })
            .array()
        })
      }
    },
    handler: async (req) => ({ variables: await services.iacExecutorService.getVariables(jobToken(req)) })
  });

  server.route({
    method: "PUT",
    url: "/job/plan",
    bodyLimit: PLAN_BODY_LIMIT_BYTES,
    config: { rateLimit: writeLimit },
    onRequest: refuseBodyWithoutJob,
    schema: {
      operationId: "uploadIacJobPlan",
      body: z.object({ planFile: Base64, planJson: Base64 }),
      response: { 200: z.object({ message: z.string() }) }
    },
    handler: async (req) => {
      await services.iacExecutorService.uploadPlan(jobToken(req), {
        planFile: Buffer.from(req.body.planFile, "base64"),
        planJson: Buffer.from(req.body.planJson, "base64")
      });
      return { message: "Plan saved" };
    }
  });

  server.route({
    method: "GET",
    url: "/job/plan",
    config: { rateLimit: readLimit },
    schema: { operationId: "downloadIacJobPlan" },
    handler: async (req, reply) => {
      const planFile = await services.iacExecutorService.getPlanFile(jobToken(req));
      return reply.header("Content-Type", "application/octet-stream").send(planFile);
    }
  });

  server.route({
    method: "POST",
    url: "/job/result",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "reportIacJobResult",
      body: z.object({
        exitCode: z.number().int().min(-1).max(255),
        errorMessage: z.string().trim().max(2000).optional()
      }),
      response: { 200: z.object({ message: z.string() }) }
    },
    handler: async (req) => {
      const run = await services.iacExecutorService.reportResult(jobToken(req), req.body);
      await services.iacIntegrations.reportRun(run);
      return { message: "Result recorded" };
    }
  });

  server.route({
    method: "GET",
    url: "/job/state",
    config: { rateLimit: readLimit },
    schema: { operationId: "getIacJobState" },
    handler: async (req, reply) => {
      const state = await services.iacExecutorService.getState(jobToken(req));
      // The engine's http backend reads 404 as "no state yet".
      if (!state) return reply.code(404).send({ message: "This project has no state yet" });
      return reply.header("Content-Type", "application/json").send(state);
    }
  });

  server.route({
    method: "POST",
    url: "/job/state/lock",
    config: { rateLimit: writeLimit },
    schema: {
      operationId: "lockIacJobState",
      // The engine's lock info. Only ID is read; the rest is kept to show whoever is refused.
      body: z.object({ ID: z.string().trim().min(1).max(128) }).passthrough(),
      response: { 200: z.object({ message: z.string() }), 423: z.record(z.unknown()) }
    },
    handler: async (req, reply) => {
      const conflict = await services.iacExecutorService.lockState(jobToken(req), {
        id: req.body.ID,
        info: req.body
      });
      // 423 with the holder's lock info is what the engine's http backend expects for a held lock.
      if (conflict) return reply.code(423).send(conflict.info);
      return { message: "Locked" };
    }
  });

  server.route({
    method: "POST",
    url: "/job/state/unlock",
    config: { rateLimit: writeLimit },
    schema: { operationId: "unlockIacJobState", response: { 200: z.object({ message: z.string() }) } },
    handler: async (req) => {
      await services.iacExecutorService.unlockState(jobToken(req));
      return { message: "Unlocked" };
    }
  });

  // Logs and state arrive as raw bytes.
  await server.register(async (scope: FastifyZodProvider) => {
    scope.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });

    scope.route({
      method: "POST",
      url: "/job/logs",
      bodyLimit: LOG_CHUNK_LIMIT_BYTES,
      config: { rateLimit: writeLimit },
      schema: {
        operationId: "appendIacJobLogs",
        body: z.instanceof(Buffer),
        response: { 200: z.object({ cancelRequested: z.boolean() }) }
      },
      handler: async (req) => services.iacExecutorService.appendLogs(jobToken(req), req.body)
    });

    scope.route({
      method: "POST",
      url: "/job/state",
      bodyLimit: IAC_STATE_MAX_BYTES,
      config: { rateLimit: writeLimit },
      onRequest: refuseBodyWithoutJob,
      schema: {
        operationId: "writeIacJobState",
        querystring: z.object({ ID: z.string().trim().min(1).max(128).optional() }),
        body: z.instanceof(Buffer),
        response: { 200: z.object({ message: z.string() }) }
      },
      handler: async (req) => {
        await services.iacExecutorService.writeState(jobToken(req), {
          state: req.body,
          engineLockId: req.query.ID ?? null
        });
        return { message: "State saved" };
      }
    });
  });
};

// Routes under /api/v1/iac/webhooks. Unauthenticated: the signature over the raw body is the credential.
export const registerIacWebhookRouter = async (server: FastifyZodProvider, services: TIacRouterServices) => {
  server.removeContentTypeParser("application/json");
  server.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  server.route({
    method: "POST",
    url: "/github/:connectionId",
    bodyLimit: WEBHOOK_BODY_LIMIT_BYTES,
    config: { rateLimit: writeLimit },
    // The body is read before the signature can be checked, so only an event addressed to a real connection is read.
    onRequest: async (req) => {
      const { connectionId } = req.params as { connectionId?: string };
      if (!req.headers["x-hub-signature-256"] || !connectionId || !z.string().uuid().safeParse(connectionId).success) {
        throw new AuthenticationRefusedError({ message: "Invalid webhook signature" });
      }
      await services.iacVcsConnectionService.assertWebhookTarget(connectionId);
    },
    schema: {
      operationId: "receiveIacGitHubWebhook",
      params: z.object({ connectionId: z.string().uuid() }),
      body: z.instanceof(Buffer),
      response: { 200: z.object({ runId: z.string().nullable() }) }
    },
    handler: async (req) => {
      const eventName = req.headers["x-github-event"];
      const signature = req.headers["x-hub-signature-256"];
      const event = typeof eventName === "string" ? eventName : undefined;
      const run = await services.iacIntegrations.receiveGitHubWebhook({
        connectionId: req.params.connectionId,
        event,
        signature: typeof signature === "string" ? signature : undefined,
        rawBody: req.body,
        toEvent: () => toIacVcsEvent(event, req.body)
      });
      return { runId: run?.id ?? null };
    }
  });
};
