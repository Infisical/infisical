import path from "node:path";

import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import fastify from "fastify";
import { Redis } from "ioredis";
/* eslint-disable no-console */
// Writes the API's OpenAPI spec without Postgres, Redis or any other service:
//
//   npm run generate:openapi-spec -- <output file>
//   npm run generate:openapi-spec -- --public <output directory>
//
// The spec comes only from route definitions, so this registers the same routes as server/app.ts on a bare
// Fastify instance, with the plugins that shape route schemas and stubs for the little that registering a
// route reads. No handler runs.
//
// The first form writes the full spec, every route and field, as a development-mode server serves it at
// /api/docs/json. --public writes what a production server serves: spec.json (/api/docs/json), spec.yaml
// (/api/docs/yaml) and tags/<slug>.json (/api/docs/json?tag=<slug>).
import { mkdir, writeFile } from "node:fs/promises";

import { registerSecretScanningWebhookRouter } from "@app/domains/domains";
import { initEnvConfig } from "@app/lib/config/env";
import { initLogger } from "@app/lib/logger";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";
import { registerResponseSchemaHooks } from "@app/server/plugins/response-schema-hooks";
import {
  fastifySwagger,
  filterSpecByTag,
  OpenApiDocument,
  prebuiltSpecFile,
  TAG_BY_SLUG
} from "@app/server/plugins/swagger";
import { registerApiRoutes } from "@app/server/routes/api-routes";

const UNUSED = "unused-while-generating-the-openapi-spec";

// Services a route reads while registering, rather than per request. Anything else throws, so a route that
// starts needing a live service at registration fails here by name instead of producing a partial spec.
const registrationServices: Record<string, unknown> = {
  // The SSO router loads OAuth strategies for the providers configured; with none, its routes are the same.
  instanceConfigService: { getOverridableEnv: async () => ({}) }
};

// Domain routers read services off the module tree at registration and only call them per request, so every path
// resolves to another stub.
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
  const args = process.argv.slice(2);
  const isPublic = args[0] === "--public";
  const output = isPublic ? args[1] : args[0];
  if (!output || output.startsWith("--")) {
    throw new Error("Usage: npm run generate:openapi-spec -- <output file> | --public <output directory>");
  }

  // Development mode un-hides every route (response-schema-hooks), which is the full spec; production leaves
  // them hidden, which is the public one. The connection settings satisfy the env schema and are never
  // connected to.
  process.env.NODE_ENV = isPublic ? "production" : "development";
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
  await server.register(fastifySwagger, { fullSpec: !isPublic });
  await server.register(websocket);

  server.decorate("services", servicesStub as never);
  // Session stores take the client while registering; lazyConnect keeps it from ever connecting.
  server.decorate("redis", new Redis({ lazyConnect: true }));
  server.decorate("cookieSigningKey", UNUSED);
  await server.register(cookie, { secret: server.cookieSigningKey });

  const instanceConfigService = registrationServices.instanceConfigService as never;
  await server.register(registerSecretScanningWebhookRouter, {
    prefix: "/secret-scanning/webhooks",
    providerEventsService: domainsStub as never,
    instanceConfigService
  });
  await registerApiRoutes(server, {
    instanceConfigService,
    domains: domainsStub as never,
    isApiRunModeEnabled: true
  });

  await server.ready();

  if (!isPublic) {
    await writeFile(output, JSON.stringify(server.swagger()));
    console.log(`Wrote the OpenAPI spec to ${output}`);
    return;
  }

  const spec = server.swagger() as unknown as OpenApiDocument;
  await mkdir(path.join(output, "tags"), { recursive: true });
  await Promise.all([
    writeFile(path.join(output, prebuiltSpecFile("json")), JSON.stringify(spec)),
    writeFile(path.join(output, prebuiltSpecFile("yaml")), server.swagger({ yaml: true })),
    ...Object.values(TAG_BY_SLUG).map((tag) =>
      writeFile(path.join(output, prebuiltSpecFile("json", tag)), JSON.stringify(filterSpecByTag(spec, tag)))
    )
  ]);
  console.log(`Wrote the public OpenAPI spec to ${output}`);
};

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
