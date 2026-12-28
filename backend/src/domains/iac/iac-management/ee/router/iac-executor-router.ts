import type { RateLimitOptions } from "@fastify/rate-limit";
import { FastifyRequest } from "fastify";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { IAC_MANAGEMENT } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { DEFAULT_RATE_LIMITS, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { IAC_PLAN_MAX_BYTES } from "../models/iac-plan-document";
import { IacRunJobType } from "../models/iac-run-job";
import { IacEngine } from "../models/iac-stack";
import { IAC_STATE_MAX_BYTES } from "../models/iac-state-document";
import { IacVariableCategory } from "../models/iac-variable";
import { toIacVcsEvent } from "./github-webhook-event";
import { TIacRouterServices } from "./types";

// Not the Authorization header: the auth plugin reads that as an Infisical token and refuses anything else.
export const IAC_JOB_TOKEN_HEADER = "x-infisical-iac-job-token";

// Under the 60 seconds most proxies allow an idle request.
const CLAIM_WAIT_MS = 25_000;
const CLAIM_POLL_MS = 1_000;
// A running job reports its progress about once a second, and job-token requests have no organization whose plan limit
// could apply, so writeLimit would throttle a handful of jobs behind one NAT address. Every request is still checked
// against its job token, before its body is read, so this only bounds what one address can send.
const jobProgressLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "onRequest",
  max: 3000,
  keyGenerator: (req) => req.realIp
};
const LOG_CHUNK_LIMIT_BYTES = 256 * 1024;
// Base64 of a plan file and its JSON, each allowed up to the limit.
const PLAN_BODY_LIMIT_BYTES = Math.ceil((IAC_PLAN_MAX_BYTES * 4) / 3) + 1024 * 1024;

const jobToken = (req: FastifyRequest): string => {
  const token = req.headers[IAC_JOB_TOKEN_HEADER];
  if (typeof token !== "string" || !token) throw new AuthenticationRefusedError({ message: "Missing job token" });
  return token;
};

const JobSpecSchema = z.object({
  jobId: z.string().describe(IAC_MANAGEMENT.EXECUTOR.jobId),
  runId: z.string().describe(IAC_MANAGEMENT.EXECUTOR.runId),
  projectId: z.string().describe(IAC_MANAGEMENT.EXECUTOR.projectId),
  stackId: z.string().describe(IAC_MANAGEMENT.EXECUTOR.stackId),
  type: z.nativeEnum(IacRunJobType).describe(IAC_MANAGEMENT.EXECUTOR.type),
  isSpeculative: z.boolean().describe(IAC_MANAGEMENT.EXECUTOR.isSpeculative),
  isDestroy: z.boolean().describe(IAC_MANAGEMENT.EXECUTOR.isDestroy),
  engine: z.nativeEnum(IacEngine).describe(IAC_MANAGEMENT.EXECUTOR.engine),
  engineVersion: z.string().describe(IAC_MANAGEMENT.EXECUTOR.engineVersion),
  customImage: z.string().nullable().describe(IAC_MANAGEMENT.EXECUTOR.customImage),
  customCommand: z.string().nullable().describe(IAC_MANAGEMENT.EXECUTOR.customCommand),
  workingDirectory: z.string().describe(IAC_MANAGEMENT.EXECUTOR.workingDirectory),
  leaseSeconds: z.number().describe(IAC_MANAGEMENT.EXECUTOR.leaseSeconds),
  maxDurationSeconds: z.number().describe(IAC_MANAGEMENT.EXECUTOR.maxDurationSeconds),
  supportsColoredLogs: z.boolean().describe(IAC_MANAGEMENT.EXECUTOR.supportsColoredLogs)
});

const Base64 = z
  .string()
  .max(PLAN_BODY_LIMIT_BYTES)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, "Must be base64");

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
      response: {
        200: z.object({
          job: z
            .object({
              token: z.string().describe(IAC_MANAGEMENT.EXECUTOR.token),
              spec: JobSpecSchema.describe(IAC_MANAGEMENT.EXECUTOR.spec)
            })
            .nullable()
            .describe(IAC_MANAGEMENT.EXECUTOR.job)
        })
      }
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
    config: { rateLimit: jobProgressLimit },
    schema: {
      operationId: "heartbeatIacJob",
      response: { 200: z.object({ cancelRequested: z.boolean().describe(IAC_MANAGEMENT.EXECUTOR.cancelRequested) }) }
    },
    handler: async (req) => services.iacExecutorService.heartbeat(jobToken(req))
  });

  server.route({
    method: "GET",
    url: "/job/source",
    config: { rateLimit: readLimit },
    schema: {
      operationId: "getIacJobSource",
      response: { 200: z.object({ url: z.string().describe(IAC_MANAGEMENT.EXECUTOR.sourceUrl) }) }
    },
    handler: async (req) => ({ url: await services.iacIntegrations.getSourceUrl(jobToken(req)) })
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
              key: z.string().describe(IAC_MANAGEMENT.EXECUTOR.variableKey),
              value: z.string().describe(IAC_MANAGEMENT.EXECUTOR.variableValue),
              category: z.nativeEnum(IacVariableCategory).describe(IAC_MANAGEMENT.EXECUTOR.variableCategory),
              isSensitive: z.boolean().describe(IAC_MANAGEMENT.EXECUTOR.variableIsSensitive),
              isHcl: z.boolean().describe(IAC_MANAGEMENT.EXECUTOR.variableIsHcl)
            })
            .array()
            .describe(IAC_MANAGEMENT.EXECUTOR.variables)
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
      body: z.object({
        planFile: Base64.describe(IAC_MANAGEMENT.EXECUTOR.planFile),
        planJson: Base64.describe(IAC_MANAGEMENT.EXECUTOR.planJson)
      }),
      response: { 200: z.object({ message: z.string().describe(IAC_MANAGEMENT.EXECUTOR.message) }) }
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
        exitCode: z.number().int().min(-1).max(255).describe(IAC_MANAGEMENT.EXECUTOR.exitCode),
        errorMessage: z.string().trim().max(2000).optional().describe(IAC_MANAGEMENT.EXECUTOR.errorMessage)
      }),
      response: { 200: z.object({ message: z.string().describe(IAC_MANAGEMENT.EXECUTOR.message) }) }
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
      body: z
        .object({ ID: z.string().trim().min(1).max(128).describe(IAC_MANAGEMENT.EXECUTOR.engineLockId) })
        .passthrough(),
      response: {
        200: z.object({ message: z.string().describe(IAC_MANAGEMENT.EXECUTOR.message) }),
        423: z.record(z.unknown()).describe(IAC_MANAGEMENT.EXECUTOR.heldEngineLock)
      }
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
    schema: {
      operationId: "unlockIacJobState",
      response: { 200: z.object({ message: z.string().describe(IAC_MANAGEMENT.EXECUTOR.message) }) }
    },
    handler: async (req) => {
      await services.iacExecutorService.unlockState(jobToken(req));
      return { message: "Unlocked" };
    }
  });

  await server.register(async (scope: FastifyZodProvider) => {
    scope.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });

    scope.route({
      method: "POST",
      url: "/job/logs",
      bodyLimit: LOG_CHUNK_LIMIT_BYTES,
      config: { rateLimit: jobProgressLimit },
      onRequest: refuseBodyWithoutJob,
      schema: {
        operationId: "appendIacJobLogs",
        body: z.instanceof(Buffer),
        response: { 200: z.object({ cancelRequested: z.boolean().describe(IAC_MANAGEMENT.EXECUTOR.cancelRequested) }) }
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
        querystring: z.object({
          ID: z.string().trim().min(1).max(128).optional().describe(IAC_MANAGEMENT.EXECUTOR.writeEngineLockId)
        }),
        body: z.instanceof(Buffer),
        response: { 200: z.object({ message: z.string().describe(IAC_MANAGEMENT.EXECUTOR.message) }) }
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

// GitHub's own cap on a delivery. A smaller limit would refuse a large push GitHub signed, and GitHub does not redeliver.
const WEBHOOK_BODY_LIMIT_BYTES = 25 * 1024 * 1024;
// Nothing proves who sent a body until all of it is read, so this bounds what unsigned bodies can hold in memory at once
// on one instance: a few deliveries of GitHub's maximum size, or thousands of ordinary ones.
const WEBHOOK_BODIES_IN_FLIGHT_BYTES = 64 * 1024 * 1024;
// GitHub gives up on a delivery after 10 seconds, so a body still arriving then is not GitHub's.
const WEBHOOK_BODY_TIMEOUT_MS = 10_000;
const WEBHOOK_SIGNATURE = /^sha256=[0-9a-f]{64}$/;
const WEBHOOK_EVENTS_READ = ["push", "pull_request"];
// Applied before the body is read, unlike writeLimit, which waits for the org's limits.
const webhookLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "onRequest",
  max: DEFAULT_RATE_LIMITS.writeLimit,
  keyGenerator: (req) => req.realIp
};

// Routes under /api/v1/iac/webhooks. Unauthenticated: the signature over the raw body is the credential.
export const registerIacWebhookRouter = async (server: FastifyZodProvider, services: TIacRouterServices) => {
  server.removeContentTypeParser("application/json");
  server.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  let bodiesInFlightBytes = 0;

  server.route({
    method: "POST",
    url: "/github",
    bodyLimit: WEBHOOK_BODY_LIMIT_BYTES,
    config: { rateLimit: webhookLimit },
    // Everything that can be decided without the body is decided before it is read.
    onRequest: async (req, reply) => {
      const signature = req.headers["x-hub-signature-256"];
      if (typeof signature !== "string" || !WEBHOOK_SIGNATURE.test(signature)) {
        throw new AuthenticationRefusedError({ message: "Invalid webhook signature" });
      }
      const eventName = req.headers["x-github-event"];
      if (typeof eventName !== "string" || !WEBHOOK_EVENTS_READ.includes(eventName)) {
        return reply.send({ runIds: [] });
      }
      const declaredBytes = Number(req.headers["content-length"]);
      if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0) {
        return reply.code(411).send({ message: "A webhook delivery must declare its Content-Length" });
      }
      // Refused by the body limit without being read.
      if (declaredBytes > WEBHOOK_BODY_LIMIT_BYTES) return;
      if (bodiesInFlightBytes + declaredBytes > WEBHOOK_BODIES_IN_FLIGHT_BYTES) {
        return reply.code(503).header("Retry-After", "10").send({
          message: "Too many webhook deliveries are arriving at once. Redeliver this one from the GitHub App."
        });
      }

      bodiesInFlightBytes += declaredBytes;
      const timeout = setTimeout(() => req.raw.destroy(), WEBHOOK_BODY_TIMEOUT_MS);
      req.raw.once("end", () => clearTimeout(timeout));
      // Fires once however the request ends: answered, refused, timed out or abandoned by the sender.
      reply.raw.once("close", () => {
        clearTimeout(timeout);
        bodiesInFlightBytes -= declaredBytes;
      });
    },
    schema: {
      operationId: "receiveIacGitHubWebhook",
      body: z.instanceof(Buffer),
      response: {
        200: z.object({ runIds: z.string().array().describe(IAC_MANAGEMENT.WEBHOOK.runIds) }),
        411: z.object({ message: z.string().describe(IAC_MANAGEMENT.WEBHOOK.message) }),
        503: z.object({ message: z.string().describe(IAC_MANAGEMENT.WEBHOOK.message) })
      }
    },
    handler: async (req) => {
      const eventName = req.headers["x-github-event"];
      const signature = req.headers["x-hub-signature-256"];
      const runs = await services.iacIntegrations.receiveGitHubWebhook({
        signature: typeof signature === "string" ? signature : undefined,
        rawBody: req.body,
        toEvent: () => toIacVcsEvent(typeof eventName === "string" ? eventName : undefined, req.body)
      });
      return { runIds: runs.map((run) => run.id) };
    }
  });
};
