// knex loads the .ts migrations and seeds with require(), which bypasses vitest's transformer.
import "tsx/cjs";

import dotenv from "dotenv";
import path from "path";

import "@app/lib/config/disable-sdk-platform-detection";

dotenv.config({ path: path.join(__dirname, "../../.env.test"), debug: true });
process.env.ALLOW_INTERNAL_IP_CONNECTIONS = "true";
// Keeps the suite off api.pwnedpasswords.com; the unit tests cover the breach check.
process.env.BREACHED_PASSWORD_CHECK_ENABLED = "false";
// Vitest 5 runs an environment's setup inside the worker's start, which it fails after a fixed 60 seconds, and
// importing the server plus migrating and booting it takes longer than that on a CI runner. So setup only starts the
// boot and returns; e2e-test/setup/await-test-server.ts, the first setup file, waits for it before any spec runs. The
// imports stay dynamic so loading this module is cheap, and they still go through this environment's module runner.
const bootTestServer = async () => {
  const [
    { initDbConnection },
    { seedData1 },
    { InstanceConfigCoreModule },
    { keyValueStoreDALFactory },
    { keyStoreFactory },
    { AuthMethod, AuthTokenType },
    { buildClickHouseFromConfig },
    { getDatabaseCredentials, initEnvConfig },
    { buildRedisFromConfig },
    { crypto },
    { initLogger },
    { queueServiceFactory },
    { main },
    { bootstrapCheck },
    { mockSmtpServer }
  ] = await Promise.all([
    import("@app/db"),
    import("@app/db/seed-data"),
    import("@app/domains/platform/instance-config-core/ce/module"),
    import("@app/keystore/key-value-store-dal"),
    import("@app/keystore/keystore"),
    import("@app/lib/auth/actor-types"),
    import("@app/lib/config/clickhouse"),
    import("@app/lib/config/env"),
    import("@app/lib/config/redis"),
    import("@app/lib/crypto/cryptography"),
    import("@app/lib/logger"),
    import("@app/queue"),
    import("@app/server/app"),
    import("@app/server/boot-strap-check"),
    import("./mocks/smtp")
  ]);

  const logger = initLogger();
  const databaseCredentials = getDatabaseCredentials(logger);

  const db = initDbConnection({
    dbConnectionUri: databaseCredentials.dbConnectionUri,
    dbRootCert: databaseCredentials.dbRootCert
  });

  const envCfg = await initEnvConfig(() => InstanceConfigCoreModule.readFipsSetting(db), logger);

  const redis = buildRedisFromConfig(envCfg);
  await redis.flushdb("SYNC");

  const clickhouseClient = buildClickHouseFromConfig(envCfg);

  try {
    // called after all tests with this env have been run
    await db.raw("DROP SCHEMA IF EXISTS public CASCADE");
    await db.schema.createSchemaIfNotExists("public");

    await db.migrate.latest({
      directory: path.join(__dirname, "../src/db/migrations"),
      extension: "ts",
      tableName: "infisical_migrations"
    });

    await db.seed.run({
      directory: path.join(__dirname, "../src/db/seeds"),
      extension: "ts"
    });

    const smtp = mockSmtpServer();
    const queue = queueServiceFactory(envCfg);
    const keyValueStoreDAL = keyValueStoreDALFactory(db);
    const keyStore = keyStoreFactory(envCfg, keyValueStoreDAL);

    const server = await main({
      db,
      smtp,
      logger,
      queue,
      keyStore,
      redis,
      clickhouse: clickhouseClient,
      envConfig: envCfg
    });

    await bootstrapCheck({ db, smtp });

    // @ts-expect-error type
    globalThis.testServer = server;
    // @ts-expect-error type
    globalThis.testSmtp = smtp;
    // @ts-expect-error type
    globalThis.testDb = db;
    // @ts-expect-error type
    globalThis.testRedis = redis;
    // @ts-expect-error type
    globalThis.testKeyStore = keyStore;
    // @ts-expect-error type
    globalThis.testQueue = queue;
    // @ts-expect-error type
    globalThis.jwtAuthToken = crypto.jwt().sign(
      {
        authTokenType: AuthTokenType.ACCESS_TOKEN,
        userId: seedData1.id,
        tokenVersionId: seedData1.token.id,
        authMethod: AuthMethod.EMAIL,
        organizationId: seedData1.organization.id,
        accessVersion: 1
      },
      envCfg.AUTH_SECRET,
      { expiresIn: envCfg.JWT_AUTH_LIFETIME }
    );
  } catch (error) {
    // eslint-disable-next-line
    console.log("[TEST] Error setting up environment", error);
    await db.destroy();
    throw error;
  }

  return { db, redis };
};

export default {
  name: "knex-env",
  transformMode: "ssr",
  // A spec can set environment variables its server boots with through its docblock, such as
  // `@vitest-environment-options {"env": {"SITE_URL": "http://localhost:8080"}}`. Vitest keys those options by the
  // environment's name, which here is this file's configured path. They are put back at teardown, since every spec runs
  // in the same process.
  async setup(_global: unknown, options: Record<string, { env?: Record<string, string> } | undefined> = {}) {
    const specEnv: Record<string, string> = Object.assign({}, ...Object.values(options).map((option) => option?.env));
    const previousEnv = Object.fromEntries(Object.keys(specEnv).map((key) => [key, process.env[key]]));
    Object.assign(process.env, specEnv);

    const boot = bootTestServer();
    // The setup file reports a failed boot; this only keeps the rejection from also surfacing as unhandled.
    boot.catch(() => {});
    // @ts-expect-error type
    globalThis.testServerReady = boot;

    // custom setup
    return {
      async teardown() {
        const { db, redis } = await boot;
        // @ts-expect-error type
        await globalThis.testQueue.shutdown();
        // @ts-expect-error type
        await globalThis.testServer.close();
        // @ts-expect-error type
        delete globalThis.testServer;
        // @ts-expect-error type
        delete globalThis.testRedis;
        // @ts-expect-error type
        delete globalThis.testKeyStore;
        // @ts-expect-error type
        delete globalThis.jwtAuthToken;
        // @ts-expect-error type
        delete globalThis.testQueue;

        await redis.flushdb("ASYNC");
        redis.disconnect();
        await db.destroy();

        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    };
  }
};
