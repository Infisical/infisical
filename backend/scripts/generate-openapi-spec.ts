import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import fastify from "fastify";
import { Redis } from "ioredis";
/* eslint-disable no-console */
// Writes the API's full OpenAPI spec without Postgres, Redis or any other service:
//
//   npm run generate:openapi-spec -- <output file>
//
// The spec comes only from route definitions, so this registers the same routes as server/app.ts on a bare
// Fastify instance, with the plugins that shape route schemas and stubs for the little that registering a
// route reads. No handler runs. It matches what a development-mode server serves at /api/docs/json.
import { writeFile } from "node:fs/promises";

import { initEnvConfig } from "@app/lib/config/env";
import { initLogger } from "@app/lib/logger";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";
import { registerResponseSchemaHooks } from "@app/server/plugins/response-schema-hooks";
import { registerSecretScanningV2Webhooks } from "@app/server/plugins/secret-scanner-v2";
import { fastifySwagger } from "@app/server/plugins/swagger";
import { registerApiRoutes } from "@app/server/routes/api-routes";

const UNUSED = "unused-while-generating-the-openapi-spec";

// Services a route reads while registering, rather than per request. Anything else throws, so a route that
// starts needing a live service at registration fails here by name instead of producing a partial spec.
const registrationServices: Record<string, unknown> = {
  // The SSO router loads OAuth strategies for the providers configured; with none, its routes are the same.
  instanceConfigService: { getOverridableEnv: async () => ({}) }
};

// Domain routers read their services off the module tree while registering but only call them per request, so any
// path resolves to another stub and nothing is ever called.
const domainsStub: object = new Proxy({}, { get: () => domainsStub });

const servicesStub = new Proxy(registrationServices, {
  get: (target, name) => {
    if (typeof name !== "string" || name in target) return target[name as string];
    // fastify.decorate probes these to tell an accessor from a value.
    if (name === "getter" || name === "setter") return undefined;
    throw new Error(`server.services.${name} is read while routes register; add a stub for it to registrationServices`);
  }
});

const run = async () => {
  const output = process.argv[2];
  if (!output) {
    throw new Error("Usage: npm run generate:openapi-spec -- <output file>");
  }

  // Development mode un-hides every route (response-schema-hooks), which is the full spec. The connection
  // settings satisfy the env schema and are never connected to.
  process.env.NODE_ENV = "development";
  process.env.DB_CONNECTION_URI ??= "postgres://unused:unused@127.0.0.1:1/unused";
  process.env.REDIS_URL ??= "redis://127.0.0.1:1";
  process.env.ENCRYPTION_KEY ??= "00000000000000000000000000000000";
  process.env.AUTH_SECRET ??= UNUSED;
  process.env.TELEMETRY_ENABLED = "false";
  process.env.PINO_LOG_LEVEL ??= "warn";
  await initEnvConfig();

  // ignoreTrailingSlash as in server/app.ts: it changes the paths the spec lists.
  const server = fastify({
    loggerInstance: initLogger(),
    ignoreTrailingSlash: true
  }).withTypeProvider<ZodTypeProvider>();
  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);

  await server.register(registerResponseSchemaHooks);
  await server.register(fastifySwagger, { fullSpec: true });
  await server.register(websocket);

  server.decorate("services", servicesStub as never);
  // Session stores take the client while registering; lazyConnect keeps it from ever connecting.
  server.decorate("redis", new Redis({ lazyConnect: true }));
  server.decorate("cookieSigningKey", UNUSED);
  await server.register(cookie, { secret: server.cookieSigningKey });

  const instanceConfigService = registrationServices.instanceConfigService as never;
  await server.register(registerSecretScanningV2Webhooks, {
    prefix: "/secret-scanning/webhooks",
    instanceConfigService
  });
  await registerApiRoutes(server, {
    instanceConfigService,
    billing: {} as never,
    inAppNotifications: {} as never,
    domains: domainsStub as never,
    isApiRunModeEnabled: true
  });

  await server.ready();
  await writeFile(output, JSON.stringify(server.swagger()));
  console.log(`Wrote the OpenAPI spec to ${output}`);
};

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
