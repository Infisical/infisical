import { Knex } from "knex";
import { z } from "zod";

import { InstanceConfigCoreModule } from "@app/domains/platform/instance-config-core/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";
import { relabelEncryptionKeyEnv } from "@app/lib/crypto/encryption-key-format";
import { removeTrailingSlash } from "@app/lib/fn";
import { zpStr } from "@app/lib/zod";

const envSchema = z
  .object({
    DB_CONNECTION_URI: zpStr(z.string().describe("Postgres database connection string")).default(
      `postgresql://${process.env.DB_USER}:${process.env.DB_PASSWORD}@${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`
    ),
    DB_ROOT_CERT: zpStr(z.string().describe("Postgres database base64-encoded CA cert").optional()),
    DB_HOST: zpStr(z.string().describe("Postgres database host").optional()),
    DB_PORT: zpStr(z.string().describe("Postgres database port").optional()).default("5432"),
    DB_USER: zpStr(z.string().describe("Postgres database username").optional()),
    DB_PASSWORD: zpStr(z.string().describe("Postgres database password").optional()),
    DB_NAME: zpStr(z.string().describe("Postgres database name").optional()),
    // TODO(akhilmhdh): will be changed to one
    ENCRYPTION_KEY: zpStr(z.string().optional()),
    ROOT_ENCRYPTION_KEY: zpStr(z.string().optional()),
    // HSM
    HSM_LIB_PATH: zpStr(z.string().optional()),
    HSM_PIN: zpStr(z.string().optional()),
    HSM_KEY_LABEL: zpStr(z.string().optional()),
    HSM_SLOT: z.coerce.number().optional().default(0),

    LICENSE_SERVER_URL: zpStr(z.string().optional().default("https://portal.infisical.com")),
    LICENSE_SERVER_V2_SERVICE_KEY: zpStr(z.string().optional()),
    LICENSE_KEY: zpStr(z.string().optional()),
    LICENSE_KEY_OFFLINE: zpStr(z.string().optional()),
    INTERNAL_REGION: zpStr(z.enum(["us", "eu"]).optional()),

    SITE_URL: zpStr(z.string().transform((val) => (val ? removeTrailingSlash(val) : val))).optional()
  })
  // To ensure that basic encryption is always possible.
  .transform((data) => ({
    ...data,
    // Mirrors env.ts: only cloud holds the License Server service key.
    isCloud: Boolean(data.LICENSE_SERVER_V2_SERVICE_KEY),
    isHsmConfigured:
      Boolean(data.HSM_LIB_PATH) && Boolean(data.HSM_PIN) && Boolean(data.HSM_KEY_LABEL) && data.HSM_SLOT !== undefined
  }));

export type TMigrationEnvConfig = z.infer<typeof envSchema>;

export const getMigrationEnvConfig = async (db: Knex) => {
  const parsedEnv = envSchema.safeParse(process.env);
  if (!parsedEnv.success) {
    // eslint-disable-next-line no-console
    console.error("Invalid environment variables. Check the error below");
    // eslint-disable-next-line no-console
    console.error(
      "Infisical now automatically runs database migrations during boot up, so you no longer need to run them separately."
    );
    // eslint-disable-next-line no-console
    console.error(parsedEnv.error.issues);
    process.exit(-1);
  }

  const fipsEnabled = await crypto.initialize(() => InstanceConfigCoreModule.readFipsSetting(db));

  // Mirrors env.ts: FIPS, or a base64 256-bit ENCRYPTION_KEY, moves the key to ROOT_ENCRYPTION_KEY. A fresh database
  // bootstraps its root key inside a migration, so this has to agree with boot.
  const envCfg = Object.freeze(relabelEncryptionKeyEnv(parsedEnv.data, { fipsEnabled }));

  return envCfg;
};
