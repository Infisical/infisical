/* eslint-disable import/extensions */
import { existsSync } from "node:fs";
import path from "node:path";

import type { ClickHouseClient } from "@clickhouse/client";
import type { FastifyCorsOptions } from "@fastify/cors";
import cors from "@fastify/cors";
import fastifyFormBody from "@fastify/formbody";
import helmet from "@fastify/helmet";
import type { FastifyRateLimitOptions } from "@fastify/rate-limit";
import ratelimiter from "@fastify/rate-limit";
import { fastifyRequestContext } from "@fastify/request-context";
import websocket from "@fastify/websocket";
import fastify from "fastify";
import { Cluster, Redis } from "ioredis";
import { Knex } from "knex";

import { createDomains } from "@app/domains/domains";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig, IS_PACKAGED, TEnvConfig } from "@app/lib/config/env";
import { cronJobFactory } from "@app/lib/cron/cron-job";
import { CustomLogger } from "@app/lib/logger/logger";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { Redlock } from "@app/lib/red-lock";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { RequestMemoizer } from "@app/lib/request-context/request-memoizer";
import { TQueueServiceFactory } from "@app/queue";
import { TSmtpService } from "@app/services/smtp/smtp-service";

import { globalRateLimiterCfg } from "./config/rateLimiter";
import { recordProjectAccess } from "./lib/project-audit-context";
import { apiMetrics } from "./plugins/api-metrics";
import { fastifyErrHandler } from "./plugins/error-handler";
import { etag } from "./plugins/etag";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "./plugins/fastify-zod";
import { fastifyIp } from "./plugins/ip";
import { maintenanceMode } from "./plugins/maintenanceMode";
import { responsePolicyHeaders } from "./plugins/response-policy-headers";
import { registerResponseSchemaHooks } from "./plugins/response-schema-hooks";
import { registerServeUI } from "./plugins/serve-ui";
import { fastifySwagger, prebuiltSpecFile } from "./plugins/swagger";
import { registerRoutes } from "./routes";

type TMain = {
  auditLogDb?: Knex;
  db: Knex;
  smtp: TSmtpService;
  logger?: CustomLogger;
  queue: TQueueServiceFactory;
  keyStore: TKeyStoreFactory;
  redis: Redis | Cluster;
  clickhouse: ClickHouseClient | null;
  envConfig: TEnvConfig;
};

// Run the server!
export const main = async ({ db, auditLogDb, smtp, logger, queue, keyStore, redis, clickhouse, envConfig }: TMain) => {
  const appCfg = getConfig();

  // Infisical Cloud request IDs carry a region segment (req-us-, req-eu-) so an ID's
  // origin is identifiable at a glance; self-hosted and dedicated stay bare req-.
  let requestIdOrigin = "";
  if (appCfg.INFISICAL_CLOUD) {
    requestIdOrigin = appCfg.INTERNAL_REGION === "eu" ? "eu-" : "us-";
  }

  const server = fastify({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...(appCfg.NODE_ENV === "test" ? { logger: false } : { loggerInstance: logger }),
    genReqId: () => `req-${requestIdOrigin}${alphaNumericNanoId(14)}`,
    // When TRUSTED_PROXY_CIDRS is configured, only requests from those sources have their
    // forwarded-IP headers honored. Unset preserves legacy behavior (trust all) for backcompat.
    trustProxy: appCfg.TRUSTED_PROXY_CIDRS ?? true,

    connectionTimeout: 100_000,
    ignoreTrailingSlash: true,
    pluginTimeout: 40_000
  }).withTypeProvider<ZodTypeProvider>();

  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);

  // @ts-expect-error akhilmhdh: even on setting it fastify as Redis | Cluster it's throwing error
  server.decorate("redis", redis);

  // ensures that we return proper zod errors instead of a 500 "something went wrong" error when someone sends a request with empty json body
  const defaultJsonParser = server.getDefaultJsonParser("error", "error");
  server.removeContentTypeParser("application/json");
  server.addContentTypeParser("application/json", { parseAs: "string" }, (req, body: string | Buffer, done) => {
    const strBody = typeof body === "string" ? body : body.toString();
    if (strBody?.length === 0) {
      done(null, {});
      return;
    }
    void defaultJsonParser(req, strBody, done);
  });

  server.addContentTypeParser("application/scim+json", { parseAs: "string" }, (_, body: string | Buffer, done) => {
    try {
      const strBody = typeof body === "string" ? body : body.toString();
      if (!strBody) {
        done(null, undefined);
        return;
      }
      const json: unknown = JSON.parse(strBody);
      done(null, json);
    } catch (err) {
      const error = err as Error;
      done(error, undefined);
    }
  });

  // Some clients (browsers, some SDKs) send POST requests with no body and no Content-Type header.
  // Fastify's default parser lookup rejects these with FST_ERR_CTP_INVALID_MEDIA_TYPE (415), which
  // then surfaces as a 500 through the error handler. This breaks endpoints that intentionally take
  // no body — e.g. POST /me/webauthn/register, POST /auth/token, POST /auth/logout.
  // A wildcard parser gracefully accepts an empty payload and leaves any non-empty body to the
  // route-specific validator, which will reject it if the endpoint actually expected a body.
  server.addContentTypeParser("*", { parseAs: "string" }, (req, body: string | Buffer, done) => {
    const strBody = body instanceof Buffer ? body.toString() : body;
    if (!strBody) {
      done(null, undefined);
      return;
    }
    const contentType = req.headers["content-type"] ?? "unknown";
    // Attach Fastify's own 415 metadata so the global error handler returns the proper Unsupported
    // Media Type response for non-empty bodies with an unmatched Content-Type, rather than a 500.
    const err = new Error(`Unsupported Media Type: ${contentType}`) as Error & {
      statusCode: number;
      code: string;
    };
    err.statusCode = 415;
    err.code = "FST_ERR_CTP_INVALID_MEDIA_TYPE";
    done(err, undefined);
  });

  try {
    await server.register(etag);

    await server.register<FastifyCorsOptions>(cors, {
      credentials: true,
      ...(appCfg.CORS_ALLOWED_ORIGINS?.length
        ? {
            origin: [...appCfg.CORS_ALLOWED_ORIGINS, ...(appCfg.SITE_URL ? [appCfg.SITE_URL] : [])]
          }
        : {
            origin: appCfg.SITE_URL || true
          }),
      ...(appCfg.CORS_ALLOWED_HEADERS?.length && {
        allowedHeaders: appCfg.CORS_ALLOWED_HEADERS
      })
    });

    await server.register(registerResponseSchemaHooks);
    // pull ip based on various proxy headers
    await server.register(fastifyIp);

    if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
      await server.register(apiMetrics);
    }

    await server.register(fastifyErrHandler);
    // npm run build writes the spec here. A server run from source has none and builds it on request.
    const prebuiltSpecDir = path.join(__dirname, "../openapi");
    const hasPrebuiltSpec = appCfg.isProductionMode && existsSync(path.join(prebuiltSpecDir, prebuiltSpecFile("json")));
    if (appCfg.isProductionMode && !hasPrebuiltSpec) {
      server.log.warn(
        `No prebuilt OpenAPI spec in '${prebuiltSpecDir}'. The first request for /api/docs/json or /api/docs/yaml will build it and block other requests while it does. Run 'npm run build' to write it.`
      );
    }
    await server.register(fastifySwagger, {
      fullSpec: appCfg.isOpenApiFullSpec,
      prebuiltDir: hasPrebuiltSpec ? prebuiltSpecDir : undefined
    });
    await server.register(fastifyFormBody);
    await server.register(websocket, {
      options: { maxPayload: 64 * 1024 } // 64 KB
    });

    // Rate limiters and security headers
    if (appCfg.isProductionMode && appCfg.isCloud) {
      await server.register<FastifyRateLimitOptions>(ratelimiter, globalRateLimiterCfg());
    }

    await server.register(helmet, { contentSecurityPolicy: false });
    await server.register(responsePolicyHeaders);

    await server.register(maintenanceMode);

    await server.register(fastifyRequestContext, {
      defaultStoreValues: (req) => ({
        reqId: req.id,
        log: req.log.child({ reqId: req.id }),
        ip: req.realIp,
        userAgent: req.headers["user-agent"],
        [RequestContextKey.Memoizer]: new RequestMemoizer()
      })
    });

    const redlock = new Redlock([redis], { retryCount: 0 });
    const cronJob = cronJobFactory({
      redis,
      redlock,
      schedulingEnabled: envConfig.isGeneralWorkerRunModeEnabled,
      maxJitterMs: envConfig.isDevelopmentMode ? 0 : undefined
    });
    if (envConfig.isGeneralWorkerRunModeEnabled) {
      cronJob.start();
    }

    // Before the routes: legacy services depend on the domains, and queue workers read the license as soon as they
    // start. Built here rather than in registerRoutes so plugins registered beside it (serve-ui) can use them too.
    const domains = await createDomains({
      db,
      auditLogDb,
      clickhouse,
      keyStore,
      mailer: smtp,
      queueService: queue,
      cronJob,
      envConfig,
      onProjectAccess: recordProjectAccess
    });
    domains.license.start();
    domains.userAccounts.start();
    domains.userFederation.start();
    domains.kmsCore.start(cronJob);
    domains.inAppNotifications.start();

    await server.register(registerRoutes, {
      smtp,
      queue,
      db,
      keyStore,
      envConfig,
      domains,
      cronJob
    });
    // After the routes: they register Alerting's consumer with Events, and an event emitted before its consumer is
    // registered writes no outbox row, so a stream failing during boot would never alert.
    await domains.auditLogStorageEe.start();

    if (appCfg.isApiRunModeEnabled) {
      await server.register(registerServeUI, {
        instanceConfigService: domains.instanceConfigCore.instanceConfigService,
        standaloneMode: appCfg.STANDALONE_MODE || IS_PACKAGED,
        dir: path.join(__dirname, IS_PACKAGED ? "../../../" : "../../")
      });
    }

    await server.ready();
    server.swagger();
    return server;
  } catch (err) {
    server.log.error(err);
    await queue.shutdown();
    process.exit(1);
  }
};
