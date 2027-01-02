import RE2 from "re2";
import { z } from "zod";

import { crypto } from "@app/lib/crypto/cryptography";
import { relabelEncryptionKeyEnv } from "@app/lib/crypto/encryption-key-format";
import { initializePqcSupport } from "@app/lib/crypto/pqc";
import { RunMode } from "@app/lib/types";
import {
  isS3DirectoryBucket,
  keyPrefixSchema,
  s3BucketNameSchema
} from "@app/services/object-storage/object-storage-path-fns";

import { removeTrailingSlash } from "../fn";
import { CustomLogger, logger as rootLogger } from "../logger/logger";
import { ms } from "../ms";
import { zpStr } from "../zod";

export const GITLAB_URL = "https://gitlab.com";

const DEFAULT_CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS: Record<string, string | number | boolean> = {
  async_insert: 1,
  // !!!NOTICE!!! by disabling wait_for_async_insert, we shouldn't suffer from the audit log queue piles up jobs
  //              issues anymore as now insert won't be blocked until the data is written to disk.
  //              However, this works at the cost of DATA LOSS if the ClickHouse server crashes
  //              before the data is written to disk.
  //              Because our Redis queue if without AOF + Fsync, may already suffer data loss issues,
  //              so it's not worsening the issue at least for now.
  //              Let's have this rolled out in production and see how things go for now,
  //              in the meantime, we should think about a better solution to handle this.
  wait_for_async_insert: 0,
  date_time_input_format: "best_effort"
};

// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any -- If `process.pkg` is set, and it's true, then it means that the app is currently running in a packaged environment (a binary)
export const IS_PACKAGED = (process as any)?.pkg !== undefined;

const zodStrBool = z
  .string()
  .optional()
  .transform((val) => val === "true");

export const rateLimitEnabledSchema = z
  .enum(["true", "false"])
  .optional()
  .transform((val) => (val === undefined ? undefined : val === "true"));

// Unset keeps rate limiting to Infisical Cloud in production; an explicit value wins either way.
export const resolveRateLimitEnabled = ({
  override,
  isProductionMode,
  isCloud
}: {
  override: boolean | undefined;
  isProductionMode: boolean;
  isCloud: boolean;
}) => override ?? (isProductionMode && isCloud);

// Which responsibilities this process takes on, as a comma-separated list. Splitting the fleet by
// run mode is what lets an API pod, a general worker pod and a secret scanning pod share one image.
export const runModesSchema = zpStr(z.string().optional())
  .transform((val) =>
    (val ?? Object.values(RunMode).join(","))
      .split(",")
      .map((mode) => mode.trim().toLowerCase())
      .filter(Boolean)
  )
  .pipe(
    z
      .nativeEnum(RunMode, {
        errorMap: () => ({
          message: `INFISICAL_RUN_MODES must be a comma-separated list of: ${Object.values(RunMode).join(", ")}`
        })
      })
      .array()
      .nonempty("INFISICAL_RUN_MODES must name at least one run mode")
  );

// The address MCP clients connect to, when a proxy serves the MCP server somewhere other than SITE_URL/api/mcp and
// forwards it there. Tokens are bound to it byte for byte (RFC 8707), which rules out a fragment or query.
export const mcpServerUrlSchema = zpStr(
  z
    .string()
    .refine((val) => {
      if (!URL.canParse(val)) return false;
      const { protocol, search, hash } = new URL(val);
      return (protocol === "https:" || protocol === "http:") && !search && !hash;
    }, "MCP_SERVER_URL must be an absolute http or https URL without a query or fragment, such as https://mcp.example.com/mcp")
    .transform(removeTrailingSlash)
    .optional()
);

/**
 * Everything a secret scan spends outside the clone and the scan itself: measuring the clone
 * (30s ceiling), writing findings, notifications and audit logs, and queue/DB overhead. Used as
 * headroom when validating the stuck-scan threshold so the reaper can't reach a healthy scan, and
 * as the scan lock TTL headroom so the lock outlives any scan the reaper would consider healthy.
 */
export const SECRET_SCANNING_SCAN_OVERHEAD = ms("5m");

/**
 * Ceiling for the `git rev-list` pass that plans a full scan's commit batches. Enumeration is a
 * traversal with no patch generation, so it is bounded separately from the scan rather than
 * spending any of the customer-tunable scan budget — but it runs between the clone and the first
 * progress update, so the stuck-scan budget has to carry it.
 */
export const SECRET_SCANNING_COMMIT_ENUMERATION_TIMEOUT = ms("5m");

/**
 * Everything a scan can spend between two progress updates that is not the customer's clone and
 * scan timeouts: enumerating the commits to batch, and the measurement and bookkeeping around them.
 */
export const SECRET_SCANNING_FIXED_SCAN_HEADROOM =
  SECRET_SCANNING_COMMIT_ENUMERATION_TIMEOUT + SECRET_SCANNING_SCAN_OVERHEAD;

/**
 * The longest a healthy scan can go without recording progress: the clone, the commit enumeration
 * and measurement that follow it, one `infisical scan` invocation, and the bookkeeping around them.
 * The stuck-scan validation and the full-scan lease TTL both key off it, so they cannot drift apart.
 */
export const getSecretScanningScanBudgetMs = (timeouts: {
  SECRET_SCANNING_CLONE_TIMEOUT: number;
  SECRET_SCANNING_SCAN_TIMEOUT: number;
}) =>
  timeouts.SECRET_SCANNING_CLONE_TIMEOUT + timeouts.SECRET_SCANNING_SCAN_TIMEOUT + SECRET_SCANNING_FIXED_SCAN_HEADROOM;

const zodTimeoutMs = ({
  envVar,
  description,
  defaultValue,
  legacyMsEnvVar
}: {
  envVar: string;
  description: string;
  defaultValue: string;
  // only for a timeout that predates this helper; a new one has no deprecated spelling to honour
  legacyMsEnvVar?: string;
}) =>
  zpStr(
    z
      .string()
      .optional()
      .describe(description)
      .transform((val, ctx) => {
        const legacyValue = legacyMsEnvVar ? process.env[legacyMsEnvVar]?.trim() || undefined : undefined;
        // the singleton logger is undefined on the first parse, which happens during telemetry setup
        if (legacyValue) {
          (rootLogger ?? console).warn(
            `Warning: The environment variable ${legacyMsEnvVar} has been deprecated. Please use ${envVar} instead.`
          );
        }

        const raw = val ?? legacyValue ?? defaultValue;

        const duration = ms(raw);
        if (duration === undefined || duration < 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              raw === legacyValue
                ? `Invalid value "${raw}" in ${legacyMsEnvVar}. Expected a positive number of milliseconds.`
                : `Invalid duration "${raw}" in ${envVar}. Expected a positive duration string such as "30s", "10m" or "6h".`
          });
          return z.NEVER;
        }

        return duration;
      })
  );

export const secretScanningTimeoutsSchema = z.object({
  SECRET_SCANNING_SCAN_TIMEOUT: zodTimeoutMs({
    envVar: "SECRET_SCANNING_SCAN_TIMEOUT",
    description: "Wall-clock ceiling for a single `infisical scan` invocation before its process group is killed",
    defaultValue: "10m",
    legacyMsEnvVar: "SECRET_SCANNING_SCAN_TIMEOUT_MS"
  }),
  SECRET_SCANNING_CLONE_TIMEOUT: zodTimeoutMs({
    envVar: "SECRET_SCANNING_CLONE_TIMEOUT",
    description: "Wall-clock ceiling for a single `git clone` invocation before its process group is killed",
    defaultValue: "10m",
    legacyMsEnvVar: "SECRET_SCANNING_CLONE_TIMEOUT_MS"
  })
});

export const getSecretScanningStuckScanTimeout = (data: z.infer<typeof secretScanningTimeoutsSchema>) =>
  getSecretScanningScanBudgetMs(data);

// The instance's own bucket for default storage. All optional: without a bucket, the instance offers none.
export const objectStorageEnvSchema = z.object({
  OBJECT_STORAGE_S3_BUCKET: zpStr(
    s3BucketNameSchema
      .refine((bucket) => !isS3DirectoryBucket(bucket), "Must be a general purpose bucket, not a directory bucket")
      .optional()
  ),
  OBJECT_STORAGE_S3_PREFIX: zpStr(keyPrefixSchema(256).optional()),
  // Any region-shaped name, so regions newer than the app connection list work. A region that doesn't exist fails the
  // startup bucket check, which logs it.
  OBJECT_STORAGE_S3_REGION: zpStr(
    z
      .string()
      .regex(new RE2(/^[a-z]{2}(-gov)?-[a-z]+-\d+$/), "Must be an AWS region, like us-east-1")
      .optional()
  ),
  OBJECT_STORAGE_S3_ACCESS_KEY_ID: zpStr(z.string().max(128).optional()),
  OBJECT_STORAGE_S3_SECRET_ACCESS_KEY: zpStr(z.string().max(256).optional())
});

// A half-set group stops the backend at startup, so a typo shows at deploy time rather than as uploads that never land.
export const checkObjectStorageEnv = (data: z.infer<typeof objectStorageEnvSchema>, ctx: z.RefinementCtx) => {
  const requireWith = (
    present: keyof z.infer<typeof objectStorageEnvSchema>,
    missing: keyof z.infer<typeof objectStorageEnvSchema>
  ) => {
    if (data[present] && !data[missing]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [missing],
        message: `${missing} must be set when ${present} is set.`
      });
    }
  };
  requireWith("OBJECT_STORAGE_S3_BUCKET", "OBJECT_STORAGE_S3_REGION");
  requireWith("OBJECT_STORAGE_S3_REGION", "OBJECT_STORAGE_S3_BUCKET");
  requireWith("OBJECT_STORAGE_S3_ACCESS_KEY_ID", "OBJECT_STORAGE_S3_SECRET_ACCESS_KEY");
  requireWith("OBJECT_STORAGE_S3_SECRET_ACCESS_KEY", "OBJECT_STORAGE_S3_ACCESS_KEY_ID");
};

// setting any of these switches SMTP from password auth to OAuth 2.0 (XOAUTH2)
export const smtpOAuthEnvSchema = z.object({
  SMTP_OAUTH_TOKEN_URL: zpStr(
    z
      .string()
      .max(2048)
      .url()
      .refine((url) => url.startsWith("https://"), "Must be an https:// URL")
      .optional()
      .describe("OAuth 2.0 token endpoint that issues the access token used to sign in to the SMTP server")
  ),
  SMTP_OAUTH_CLIENT_ID: zpStr(z.string().max(512).optional()),
  SMTP_OAUTH_CLIENT_SECRET: zpStr(z.string().max(4096).optional()),
  SMTP_OAUTH_SCOPE: zpStr(z.string().max(2048).optional()),
  SMTP_OAUTH_REFRESH_TOKEN: zpStr(
    z
      .string()
      .max(8192)
      .optional()
      .describe("Selects the refresh token grant. Without it, the client credentials grant is used.")
  )
});

const SMTP_OAUTH_ENV_KEYS = Object.keys(smtpOAuthEnvSchema.shape) as (keyof z.infer<typeof smtpOAuthEnvSchema>)[];

// fail at boot on a half-set group, otherwise a typo only shows up as emails that never send
export const checkSmtpOAuthEnv = (
  data: z.infer<typeof smtpOAuthEnvSchema> & { SMTP_USERNAME?: string; SMTP_PASSWORD?: string },
  ctx: z.RefinementCtx
) => {
  if (!SMTP_OAUTH_ENV_KEYS.some((key) => data[key])) return;

  const addIssue = (path: string, message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });

  (["SMTP_OAUTH_TOKEN_URL", "SMTP_OAUTH_CLIENT_ID", "SMTP_USERNAME"] as const).forEach((key) => {
    if (!data[key]) addIssue(key, `${key} must be set to use OAuth for SMTP.`);
  });
  if (!data.SMTP_OAUTH_REFRESH_TOKEN && !data.SMTP_OAUTH_CLIENT_SECRET) {
    addIssue(
      "SMTP_OAUTH_CLIENT_SECRET",
      "SMTP_OAUTH_CLIENT_SECRET must be set when SMTP_OAUTH_REFRESH_TOKEN is not, because the client credentials grant requires it."
    );
  }
  if (data.SMTP_PASSWORD) {
    addIssue("SMTP_PASSWORD", "SMTP_PASSWORD must not be set together with the SMTP_OAUTH_* variables. Remove one.");
  }
};

const databaseReadReplicaSchema = z
  .object({
    DB_CONNECTION_URI: z.string().describe("Postgres read replica database connection string"),
    DB_ROOT_CERT: zpStr(z.string().optional().describe("Postgres read replica database certificate string"))
  })
  .array()
  .optional();

const envSchema = z
  .object({
    INFISICAL_PLATFORM_VERSION: zpStr(z.string().optional()),
    KUBERNETES_AUTO_FETCH_SERVICE_ACCOUNT_TOKEN: zodStrBool.default("false"),
    PORT: z.coerce.number().default(IS_PACKAGED ? 8080 : 4000),
    DISABLE_SECRET_SCANNING: z
      .enum(["true", "false"])
      .default("false")
      .transform((el) => el === "true"),
    DISABLE_UPDATE_CHECK: zodStrBool.default("false"),
    BREACHED_PASSWORD_CHECK_ENABLED: zodStrBool
      .optional()
      .describe(
        "Check new passwords against Have I Been Pwned. When unset, on for Infisical Cloud and Dedicated and off for self-hosted."
      ),
    REDIS_URL: zpStr(z.string().optional()),
    REDIS_USERNAME: zpStr(z.string().optional()),
    REDIS_PASSWORD: zpStr(z.string().optional()),
    REDIS_SENTINEL_HOSTS: zpStr(
      z
        .string()
        .optional()
        .describe("Comma-separated list of Sentinel host:port pairs. Eg: 192.168.65.254:26379,192.168.65.254:26380")
    ),
    REDIS_SENTINEL_MASTER_NAME: zpStr(
      z.string().optional().default("mymaster").describe("The name of the Redis master set monitored by Sentinel")
    ),
    REDIS_SENTINEL_ENABLE_TLS: zodStrBool
      .optional()
      .describe("Whether to use TLS/SSL for the connections to Redis Sentinel and to the Redis nodes it reports"),
    REDIS_SENTINEL_USERNAME: zpStr(z.string().optional().describe("Authentication username for Redis Sentinel")),
    REDIS_SENTINEL_PASSWORD: zpStr(z.string().optional().describe("Authentication password for Redis Sentinel")),
    REDIS_CLUSTER_HOSTS: zpStr(
      z
        .string()
        .optional()
        .describe("Comma-separated list of Redis Cluster host:port pairs. Eg: 192.168.65.254:6379,192.168.65.254:6380")
    ),
    REDIS_READ_REPLICAS: zpStr(
      z
        .string()
        .optional()
        .describe(
          "Comma-separated list of Redis read replicas host:port pairs. Eg: 192.168.65.254:6379,192.168.65.254:6380"
        )
    ),
    REDIS_CLUSTER_ENABLE_TLS: z
      .enum(["true", "false"])
      .default("false")
      .transform((el) => el === "true"),
    REDIS_CLUSTER_AWS_ELASTICACHE_DNS_LOOKUP_MODE: z
      .enum(["true", "false"])
      .default("false")
      .transform((el) => el === "true"),
    HOST: zpStr(z.string().default("localhost")),
    DB_CONNECTION_URI: zpStr(z.string().describe("Postgres database connection string")).default(
      `postgresql://${process.env.DB_USER}:${process.env.DB_PASSWORD}@${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`
    ),
    AUDIT_LOGS_DB_CONNECTION_URI: zpStr(
      z.string().describe("Postgres database connection string for Audit logs").optional()
    ),
    AUDIT_LOGS_DB_ROOT_CERT: zpStr(
      z.string().describe("Postgres database base64-encoded CA cert for Audit logs").optional()
    ),
    CLICKHOUSE_URL: zpStr(
      z
        .string()
        .optional()
        .describe("ClickHouse connection URL. Eg: http://localhost:8123 or https://user:password@host:8443/database")
    ),
    CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS: zpStr(
      z
        .string()
        .optional()
        .transform((val) => {
          if (!val || val.trim() === "") return DEFAULT_CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS;
          return JSON.parse(val) as Record<string, string | number | boolean>;
        })
        .default(JSON.stringify(DEFAULT_CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS))
        .describe(
          'ClickHouse insert settings as JSON. Eg: {"async_insert":1,"wait_for_async_insert":1}. Applied when inserting audit logs.'
        )
    ),
    CLICKHOUSE_AUDIT_LOG_ENGINE: zpStr(
      z
        .string()
        .optional()
        .default("ReplacingMergeTree")
        .describe(
          "ClickHouse engine for the audit_logs table. Used during migrations. Eg: ReplacingMergeTree or SharedReplacingMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')"
        )
    ),
    CLICKHOUSE_AUDIT_LOG_TABLE_NAME: zpStr(
      z.string().optional().default("audit_logs").describe("ClickHouse table name for audit logs")
    ),
    CLICKHOUSE_AUDIT_LOG_ENABLED: zodStrBool.default("true").describe("Enable inserting audit logs into ClickHouse"),
    AUDIT_LOG_STREAMS_ENABLED: zodStrBool.default("true").describe("Enable sending audit logs to external log streams"),
    AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED: zodStrBool
      .default("true")
      .describe("Serve the managed MCP gateway every Agent Vault project has"),
    GENERATE_SANITIZED_SCHEMA: zodStrBool
      .default("false")
      .describe("Generate sanitized schema with views after migrations"),
    FAIL_ON_SANITIZED_SCHEMA_ERROR: zodStrBool
      .default("false")
      .describe("Exit startup when sanitized schema generation fails"),
    SANITIZED_SCHEMA_ROLE: zpStr(
      z.string().describe("PostgreSQL role to grant read access to the sanitized schema").optional()
    ),
    MAX_LEASE_LIMIT: z.coerce.number().default(10000),
    SECRET_READ_CONCURRENCY_LIMIT_MODE: z
      .enum(["off", "observe", "enforce"])
      .default("off")
      .describe(
        "How the limit on the secrets that API requests to list secrets hold in memory at once per instance is applied: off, observe (count them and report the requests that would be refused) or enforce (refuse a request when the instance has no room for it)"
      ),
    SECRET_READ_HEAP_BASELINE_BYTES: z.coerce
      .number()
      .int()
      .min(0)
      .default(536_870_912)
      .describe("Memory an idle, warmed-up instance uses, in bytes. Requests to list secrets can't use it"),
    SECRET_READ_HEAP_RESERVE_BYTES: z.coerce
      .number()
      .int()
      .min(0)
      .default(536_870_912)
      .describe(
        "Memory, in bytes, kept free for other requests and garbage collection while requests to list secrets are at their limit"
      ),
    SECRET_READ_PEAK_BYTES_PER_SECRET: z.coerce
      .number()
      .int()
      .min(1)
      .default(16_384)
      .describe(
        "Peak memory one secret takes during a request to list secrets, including decryption and the response, in bytes"
      ),
    SECRET_READ_DEFAULT_SECRET_WEIGHT: z.coerce
      .number()
      .int()
      .min(1)
      .default(100)
      .describe(
        "Secrets a request to list secrets is assumed to return when this instance hasn't seen that request before"
      ),
    SECRET_READ_ORG_BUDGET_MODE: z
      .enum(["off", "observe", "enforce"])
      .default("off")
      .describe(
        "How the per-organization secret read budget is applied: off, observe (count and report what would be refused) or enforce (refuse reads once the budget is spent)"
      ),
    SECRET_READ_ORG_BUDGET: z.coerce
      .number()
      .int()
      .min(1)
      .default(1000)
      .describe(
        "Credits an organization may spend on reading secrets per minute. A read costs one credit per SECRET_READ_ORG_BUDGET_SECRETS_PER_CREDIT secrets it returns, rounded up; a read of a single secret that has to search the folder's imports costs one credit per SECRET_READ_ORG_BUDGET_SECRETS_PER_CREDIT imported secrets it loads"
      ),
    SECRET_READ_ORG_BUDGET_SECRETS_PER_CREDIT: z.coerce
      .number()
      .int()
      .min(1)
      .default(100)
      .describe(
        "Secrets one credit of the per-organization secret read budget covers; a read costs its secret count divided by this, rounded up"
      ),
    SECRET_SIZE_LIMIT_MODE: z
      .enum(["off", "observe", "enforce"])
      .default("off")
      .describe(
        "How SECRET_VALUE_MAX_BYTES and SECRET_FOLDER_MAX_BYTES are applied on Infisical Cloud: off, observe (log and count the writes that would be refused) or enforce (refuse them). Self-hosted instances never apply them"
      ),
    SECRET_VALUE_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .default(65_536)
      .describe(
        "Largest secret value that can be saved, in bytes, when SECRET_SIZE_LIMIT_MODE applies it. Values written before a lower limit keep working and can be read or deleted. API requests are also limited to 1 MB, so a higher value has no effect past that"
      ),
    SECRET_FOLDER_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .default(1_048_576)
      .describe(
        "Largest total size of the secrets in one folder (names, values, comments and metadata, not counting subfolders), in bytes, when SECRET_SIZE_LIMIT_MODE applies it. Shared secrets and each user's personal overrides are separate totals, each held to this limit. A write that would grow a folder past it is refused; a folder already over it can still be read, shrunk and deleted"
      ),
    SECRET_READ_LARGE_RESPONSE_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .default(33_554_432)
      .describe(
        "Size, in bytes, above which a request to list secrets is logged and counted as a large read (infisical.secret.read.large_response.count)"
      ),
    MAX_SECRETS_PER_BATCH_REQUEST: zpStr(
      z.coerce
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Most secrets one batch create or update request may include. Unset, they have no limit")
    ),
    DB_ROOT_CERT: zpStr(z.string().describe("Postgres database base64-encoded CA cert").optional()),
    DB_HOST: zpStr(z.string().describe("Postgres database host").optional()),
    DB_PORT: zpStr(z.string().describe("Postgres database port").optional()).default("5432"),
    DB_USER: zpStr(z.string().describe("Postgres database username").optional()),
    DB_PASSWORD: zpStr(z.string().describe("Postgres database password").optional()),
    DB_NAME: zpStr(z.string().describe("Postgres database name").optional()),
    DB_READ_REPLICAS: zpStr(z.string().describe("Postgres read replicas").optional()),
    DB_POOL_MIN: z.coerce.number().int().min(0).default(0).describe("Minimum primary Postgres pool connections"),
    DB_POOL_MAX: z.coerce.number().int().min(1).default(10).describe("Maximum primary Postgres pool connections"),
    DB_REPLICA_POOL_MIN: z.coerce
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Minimum pool connections per Postgres read replica"),
    DB_REPLICA_POOL_MAX: z.coerce
      .number()
      .int()
      .min(1)
      .default(10)
      .describe("Maximum pool connections per Postgres read replica"),
    AUDIT_LOGS_DB_POOL_MIN: z.coerce
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Minimum audit log Postgres pool connections"),
    AUDIT_LOGS_DB_POOL_MAX: z.coerce
      .number()
      .int()
      .min(1)
      .default(10)
      .describe("Maximum audit log Postgres pool connections"),
    BCRYPT_SALT_ROUND: z.number().optional(), // note(daniel): this is deprecated, use SALT_ROUNDS instead. only keeping this for backwards compatibility.
    NODE_ENV: z.enum(["development", "test", "production"]).default("production"),
    SALT_ROUNDS: z.coerce.number().default(10),
    INITIAL_ORGANIZATION_NAME: zpStr(z.string().optional()),
    INSTANCE_SETUP_TOKEN: zpStr(z.string().min(6).max(32).optional()),
    // TODO(akhilmhdh): will be changed to one
    ENCRYPTION_KEY: zpStr(z.string().optional()),
    ROOT_ENCRYPTION_KEY: zpStr(z.string().optional()),
    // A convergence window, not a rollback window: it lets instances that have not restarted onto the
    // new key keep booting, and covers a new key that turns out to be lost. Then the old key is gone.
    KMS_ROOT_KEY_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    INFISICAL_RUN_MODES: runModesSchema,
    HTTPS_ENABLED: zodStrBool,
    ROTATION_DEVELOPMENT_MODE: zodStrBool.default("false").optional(),
    DAILY_RESOURCE_CLEAN_UP_DEVELOPMENT_MODE: zodStrBool.default("false").optional(),

    OPENAPI_FULL_SPEC: zodStrBool.default("false").optional(),
    ALLOW_CRON_JOB_TRIGGER: zodStrBool.default("false"),
    ACME_DEVELOPMENT_MODE: zodStrBool.default("false").optional(),
    // Azurite-style endpoint for local and e2e testing; the account name is appended as a path segment
    AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL: zpStr(z.string().url().optional()),
    ACME_SKIP_UPSTREAM_VALIDATION: zodStrBool.default("false").optional(),
    ACME_DEVELOPMENT_HTTP01_CHALLENGE_HOST_OVERRIDES: zpStr(
      z
        .string()
        .optional()
        .transform((val) => {
          if (!val) return {};
          return JSON.parse(val) as Record<string, string>;
        })
        .default("{}")
    ),
    ACME_DNS_RESOLVER_SERVERS: zpStr(
      z
        .string()
        .optional()
        .transform((val) => {
          if (!val) return [];
          return val.split(",");
        })
    ),
    ACME_DNS_RESOLVE_RESOLVER_SERVERS_HOST_ENABLED: zodStrBool.default("false").optional(),
    DNS_MADE_EASY_SANDBOX_ENABLED: zodStrBool.default("false").optional(),
    // smtp options
    SMTP_HOST: zpStr(z.string().optional()),
    SMTP_IGNORE_TLS: zodStrBool.default("false"),
    SMTP_REQUIRE_TLS: zodStrBool.default("true"),
    SMTP_TLS_REJECT_UNAUTHORIZED: zodStrBool.default("true"),
    SMTP_PORT: z.coerce.number().default(587),
    SMTP_USERNAME: zpStr(z.string().optional()),
    SMTP_PASSWORD: zpStr(z.string().optional()),
    SMTP_FROM_ADDRESS: zpStr(z.string().optional()),
    SMTP_FROM_NAME: zpStr(z.string().optional().default("Infisical")),
    SMTP_HELO_HOST: zpStr(
      z
        .string()
        .optional()
        .describe(
          "Hostname announced in the SMTP EHLO/HELO greeting. Defaults to the OS hostname, which may not be a valid FQDN inside containers."
        )
    ),
    SMTP_CUSTOM_CA_CERT: zpStr(
      z.string().optional().describe("Base64 encoded custom CA certificate PEM(s) for the SMTP server")
    ),
    ...smtpOAuthEnvSchema.shape,
    COOKIE_SECRET_SIGN_KEY: zpStr(z.string().min(32).optional()),

    // Ensure that the SITE_URL never ends with a trailing slash
    SITE_URL: zpStr(z.string().transform((val) => (val ? removeTrailingSlash(val) : val))).optional(),
    MCP_SERVER_URL: mcpServerUrlSchema,
    // Telemetry
    TELEMETRY_ENABLED: zodStrBool.default("true"),
    POSTHOG_HOST: zpStr(z.string().optional().default("https://app.posthog.com")),
    POSTHOG_PROJECT_API_KEY: zpStr(z.string().optional().default("phc_swoSUd69FLA4ztGPkBhnNHDVbrssfPkuYEGCquN33FCX")),
    LOOPS_API_KEY: zpStr(z.string().optional()),
    // HubSpot Forms API for capturing signups
    HUBSPOT_PORTAL_ID: zpStr(z.string().optional()),
    HUBSPOT_SIGNUP_FORM_ID: zpStr(z.string().optional()),
    // In-app announcements (Contentful). Public read-only delivery token; safe to bake in defaults.
    // Self-hosted admins can disable outbound calls with ANNOUNCEMENTS_ENABLED=false.
    ANNOUNCEMENTS_ENABLED: zodStrBool.default("true"),
    CONTENTFUL_SPACE_ID: zpStr(z.string().optional()),
    CONTENTFUL_DELIVERY_TOKEN: zpStr(z.string().optional()),
    CONTENTFUL_ENVIRONMENT: zpStr(z.string().optional().default("master")),
    // GitHub API token for upgrade path tool
    GITHUB_API_TOKEN: zpStr(z.string().optional()),
    // Secrets activation nudge tuning. Controls the org size/age window in which the
    // member-invite activation banner appears.
    SECRETS_ACTIVATION_ORG_MAX_AGE_MONTHS: z.coerce.number().default(2),
    SECRETS_ACTIVATION_ORG_MAX_MEMBERS: z.coerce.number().default(5),
    // jwt options
    AUTH_SECRET: zpStr(z.string()).default(process.env.JWT_AUTH_SECRET), // for those still using old JWT_AUTH_SECRET
    JWT_AUTH_LIFETIME: zpStr(z.string().default("10d")),
    JWT_SIGNUP_LIFETIME: zpStr(z.string().default("15m")),
    JWT_REFRESH_LIFETIME: zpStr(z.string().default("90d")),
    JWT_INVITE_LIFETIME: zpStr(z.string().default("1d")),
    JWT_MFA_LIFETIME: zpStr(z.string().default("5m")),
    JWT_PROVIDER_AUTH_LIFETIME: zpStr(z.string().default("15m")),
    MAX_MACHINE_IDENTITY_TOKEN_AGE: zpStr(
      z
        .string()
        .default("90d")
        .transform((val) => Math.floor(ms(val) / 1000))
    ),
    LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT: zpStr(
      z.coerce.date().default(new Date("2026-05-04T00:00:00.000Z"))
    ),
    // Oauth
    DEFAULT_SAML_ORG_SLUG: zpStr(z.string().optional()).default(process.env.NEXT_PUBLIC_SAML_ORG_SLUG),
    // integration client secrets
    // heroku
    CLIENT_ID_HEROKU: zpStr(z.string().optional()),
    CLIENT_SECRET_HEROKU: zpStr(z.string().optional()),
    // vercel
    CLIENT_ID_VERCEL: zpStr(z.string().optional()),
    CLIENT_SECRET_VERCEL: zpStr(z.string().optional()),
    CLIENT_SLUG_VERCEL: zpStr(z.string().optional()),
    // netlify
    CLIENT_ID_NETLIFY: zpStr(z.string().optional()),
    CLIENT_SECRET_NETLIFY: zpStr(z.string().optional()),
    // bit bucket
    CLIENT_ID_BITBUCKET: zpStr(z.string().optional()),
    CLIENT_SECRET_BITBUCKET: zpStr(z.string().optional()),
    // gcp secret manager
    CLIENT_ID_GCP_SECRET_MANAGER: zpStr(z.string().optional()),
    CLIENT_SECRET_GCP_SECRET_MANAGER: zpStr(z.string().optional()),
    // github oauth
    CLIENT_ID_GITHUB: zpStr(z.string().optional()),
    CLIENT_SECRET_GITHUB: zpStr(z.string().optional()),
    // github app
    CLIENT_ID_GITHUB_APP: zpStr(z.string().optional()),
    CLIENT_SECRET_GITHUB_APP: zpStr(z.string().optional()),
    CLIENT_PRIVATE_KEY_GITHUB_APP: zpStr(z.string().optional()),
    CLIENT_APP_ID_GITHUB_APP: z.coerce.number().optional(),
    CLIENT_SLUG_GITHUB_APP: zpStr(z.string().optional()),

    // azure
    CLIENT_ID_AZURE: zpStr(z.string().optional()),
    CLIENT_SECRET_AZURE: zpStr(z.string().optional()),
    // aws
    CLIENT_ID_AWS_INTEGRATION: zpStr(z.string().optional()),
    CLIENT_SECRET_AWS_INTEGRATION: zpStr(z.string().optional()),
    // gitlab
    CLIENT_ID_GITLAB: zpStr(z.string().optional()),
    CLIENT_SECRET_GITLAB: zpStr(z.string().optional()),
    URL_GITLAB_URL: zpStr(z.string().optional().default(GITLAB_URL)),
    // SECRET-SCANNING
    SECRET_SCANNING_WEBHOOK_PROXY: zpStr(z.string().optional()),
    SECRET_SCANNING_WEBHOOK_SECRET: zpStr(z.string().optional()),
    SECRET_SCANNING_GIT_APP_ID: zpStr(z.string().optional()),
    SECRET_SCANNING_PRIVATE_KEY: zpStr(z.string().optional()),
    SECRET_SCANNING_ORG_WHITELIST: zpStr(z.string().optional()),
    SECRET_SCANNING_GIT_APP_SLUG: zpStr(z.string().default("infisical-radar")),
    ...secretScanningTimeoutsSchema.shape,
    ...objectStorageEnvSchema.shape,
    SECRET_SCANNING_MEMORY_LIMIT_MB: z.coerce
      .number()
      .int()
      .min(0)
      .default(2048)
      .describe(
        "Soft memory ceiling (GOMEMLIMIT) handed to the Go scanner process. The runtime GCs harder as it approaches the limit rather than growing. Set to 0 to disable."
      ),
    SECRET_SCANNING_CPU_THREADS: z.coerce
      .number()
      .int()
      .min(0)
      .default(1)
      .describe(
        "CPU thread ceiling for scanning child processes, applied as GOMAXPROCS to the Go scanner and pack.threads to git clone. Both otherwise use every core on the host, so one full scan can saturate the instance. Set to 0 to remove the cap."
      ),
    SECRET_SCANNING_COMMIT_BATCH_SIZE: z.coerce
      .number()
      .int()
      .min(0)
      .default(5_000)
      .describe(
        "Commits scanned per `infisical scan` invocation during a full scan. Each batch's findings and resume point are persisted before the next one starts, so a worker killed mid-scan resumes rather than restarting. Set to 0 to scan the whole history in a single invocation."
      ),
    SECRET_SCANNING_MAX_REPO_SIZE_MB: z.coerce
      .number()
      .int()
      .min(0)
      .default(5120)
      .describe("Repositories larger than this are rejected before/after cloning. Set to 0 to disable."),
    // LICENSE
    // The License Server host. Serves both the self-hosted token endpoint and the entitlement API.
    LICENSE_SERVER_URL: zpStr(z.string().optional().default("https://portal.infisical.com")),
    LICENSE_KEY: zpStr(z.string().optional()),
    LICENSE_KEY_OFFLINE: zpStr(z.string().optional()),
    LICENSE_SERVER_V2_SERVICE_KEY: zpStr(z.string().optional()),

    // GENERIC
    STANDALONE_MODE: z
      .enum(["true", "false"])
      .transform((val) => val === "true" || IS_PACKAGED)
      .optional(),
    INFISICAL_CLOUD: zodStrBool.default("false"),
    INFISICAL_DEDICATED: zodStrBool.default("false"),
    MAINTENANCE_MODE: zodStrBool.default("false"),
    RATE_LIMIT_ENABLED: rateLimitEnabledSchema.describe(
      "Turn API rate limiting on (true) or off (false). Unset, it is on only for Infisical Cloud. Limits come from the license plan's rate limits, and counters are shared across instances through Redis"
    ),
    CAPTCHA_SECRET: zpStr(z.string().optional()),
    CAPTCHA_SITE_KEY: zpStr(z.string().optional()),
    INTERCOM_ID: zpStr(z.string().optional()),
    CDN_HOST: zpStr(z.string().optional()),

    // TELEMETRY
    OTEL_TELEMETRY_COLLECTION_ENABLED: zodStrBool.default("false"),
    OTEL_EXPORT_OTLP_ENDPOINT: zpStr(z.string().optional()),
    OTEL_OTLP_PUSH_INTERVAL: z.coerce.number().default(30000),
    OTEL_COLLECTOR_BASIC_AUTH_USERNAME: zpStr(z.string().optional()),
    OTEL_COLLECTOR_BASIC_AUTH_PASSWORD: zpStr(z.string().optional()),
    OTEL_EXPORT_TYPE: z.enum(["prometheus", "otlp"]).optional(),
    OTEL_DROP_HIGH_CARDINALITY_METERS: zodStrBool.default("false"),
    OTEL_DIAG_LOG_LEVEL: zpStr(z.string().optional()),
    OTEL_HTTP_INSTRUMENTATION_ENABLED: zodStrBool.default("true"),

    PYLON_API_KEY: zpStr(z.string().optional()),
    DISABLE_AUDIT_LOG_GENERATION: zodStrBool.default("false"),
    SSL_CLIENT_CERTIFICATE_HEADER_KEY: zpStr(z.string().optional()).default("x-ssl-client-cert"),
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY: zpStr(z.string().optional()).default(
      "x-identity-tls-cert-auth-client-cert"
    ),
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY: zpStr(z.string().optional()),
    WORKFLOW_SLACK_CLIENT_ID: zpStr(z.string().optional()),
    WORKFLOW_SLACK_CLIENT_SECRET: zpStr(z.string().optional()),
    WORKFLOW_SLACK_SIGNING_SECRET: zpStr(z.string().optional()),
    ENABLE_MSSQL_SECRET_ROTATION_ENCRYPT: zodStrBool.default("true"),

    // Special Detection Feature
    PARAMS_FOLDER_SECRET_DETECTION_PATHS: zpStr(
      z
        .string()
        .optional()
        .transform((val) => {
          if (!val) return undefined;
          return JSON.parse(val) as { secretPath: string; projectId: string }[];
        })
    ),
    PARAMS_FOLDER_SECRET_DETECTION_ENTROPY: z.coerce.number().optional().default(3.7),

    INFISICAL_PRIMARY_INSTANCE_URL: zpStr(z.string().optional()),

    // HSM
    HSM_LIB_PATH: zpStr(z.string().optional()),
    HSM_PIN: zpStr(z.string().optional()),
    HSM_KEY_LABEL: zpStr(z.string().optional()),
    HSM_SLOT: z.coerce.number().optional().default(0),

    USE_PG_QUEUE: zodStrBool.default("false"),
    SHOULD_INIT_PG_QUEUE: zodStrBool.default("false"),

    /* Gateway----------------------------------------------------------------------------- */
    RELAY_AUTH_SECRET: zpStr(z.string().optional()),

    DYNAMIC_SECRET_ALLOW_INTERNAL_IP: zodStrBool.default("false"),
    AUDIT_LOG_STREAM_ALLOW_INTERNAL_IP: zodStrBool.default("false"),
    ALERT_WEBHOOK_ALLOW_HTTP: zodStrBool.default("false"),
    ALERT_WEBHOOK_ALLOW_INTERNAL_IP: zodStrBool.default("false"),
    S3_COMPATIBLE_STORAGE_ALLOW_INTERNAL_IP: zodStrBool.default("false"),
    EXTERNAL_KMS_ALLOW_INTERNAL_IP: zodStrBool.default("false"),
    DYNAMIC_SECRET_AWS_ACCESS_KEY_ID: zpStr(z.string().optional()).default(
      process.env.INF_APP_CONNECTION_AWS_ACCESS_KEY_ID
    ),
    DYNAMIC_SECRET_AWS_SECRET_ACCESS_KEY: zpStr(z.string().optional()).default(
      process.env.INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY
    ),

    // PAM AWS credentials (for AWS IAM PAM resource type)
    PAM_AWS_ACCESS_KEY_ID: zpStr(z.string().optional()),
    PAM_AWS_SECRET_ACCESS_KEY: zpStr(z.string().optional()),

    // Infisical-managed honey tokens: decoy IAM users live in one AWS account the operator runs,
    // and its CloudFormation stack signs trigger webhooks with this instance-wide key.
    HONEY_TOKEN_MANAGED_WEBHOOK_SIGNING_KEY: zpStr(
      z
        .string()
        .regex(
          /^[a-fA-F0-9]{64}$/,
          "HONEY_TOKEN_MANAGED_WEBHOOK_SIGNING_KEY must be 64 hex characters (32 random bytes), e.g. from `openssl rand -hex 32`"
        )
        .optional()
    ),
    HONEY_TOKEN_MANAGED_AWS_ROLE_ARN: zpStr(z.string().optional()),
    // Fall back to the identity Infisical already uses to assume roles in other AWS accounts.
    HONEY_TOKEN_MANAGED_AWS_ACCESS_KEY_ID: zpStr(z.string().optional()).default(
      process.env.INF_APP_CONNECTION_AWS_ACCESS_KEY_ID
    ),
    HONEY_TOKEN_MANAGED_AWS_SECRET_ACCESS_KEY: zpStr(z.string().optional()).default(
      process.env.INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY
    ),
    HONEY_TOKEN_MANAGED_AWS_IAM_PATH: zpStr(
      z
        .string()
        .regex(/^\/([\w+=,.@-]+\/)*$/, "HONEY_TOKEN_MANAGED_AWS_IAM_PATH must start and end with '/'")
        .default("/infisical-honey-tokens/")
    ),
    /* ----------------------------------------------------------------------------- */

    /* App Connections ----------------------------------------------------------------------------- */
    ALLOW_INTERNAL_IP_CONNECTIONS: zodStrBool.default("false"),

    // Forces outbound requests made through the SSRF-safe HTTP client to use
    // direct egress (axios `proxy: false`), so the resolved-and-pinned target
    // IP cannot be bypassed by an ambient HTTP(S)_PROXY.
    SAFE_REQUEST_FORCE_DIRECT_EGRESS: zodStrBool.default("false"),

    // datadog
    SHOULD_USE_DATADOG_TRACER: zodStrBool.default("false"),
    DATADOG_PROFILING_ENABLED: zodStrBool.default("false"),
    DATADOG_ENV: zpStr(z.string().optional().default("prod")),
    DATADOG_SERVICE: zpStr(z.string().optional().default("infisical-core")),
    DATADOG_HOSTNAME: zpStr(z.string().optional()),

    // PIT
    PIT_CHECKPOINT_WINDOW: zpStr(z.string().optional().default("100")),
    PIT_TREE_CHECKPOINT_WINDOW: zpStr(z.string().optional().default("200")),

    /* CORS ----------------------------------------------------------------------------- */
    CORS_ALLOWED_ORIGINS: zpStr(
      z
        .string()
        .optional()
        .transform((val) => {
          if (!val) return undefined;
          return JSON.parse(val) as string[];
        })
    ),
    CORS_ALLOWED_HEADERS: zpStr(
      z
        .string()
        .optional()
        .transform((val) => {
          if (!val) return undefined;
          return JSON.parse(val) as string[];
        })
    ),

    // Reverse Proxy -----------------------------------------------------------------------------
    // Comma-separated list of trusted proxy CIDRs (e.g. "10.0.0.0/8,172.16.0.0/12") or
    // proxy-addr aliases ("loopback", "linklocal", "uniquelocal"). When set, requests whose
    // socket remote address is NOT in this set will have forwarded-IP headers ignored; the
    // socket address is used as the real IP. When unset, legacy first-header-wins behavior
    // is preserved for backwards compatibility.
    TRUSTED_PROXY_CIDRS: zpStr(z.string().optional()),

    /* OracleDB ----------------------------------------------------------------------------- */
    TNS_ADMIN: zpStr(z.string().optional()),

    /* INTERNAL ----------------------------------------------------------------------------- */
    INTERNAL_REGION: zpStr(z.enum(["us", "eu"]).optional()),
    // Strictly internal. Infrastructure Management is not yet advertised or recommended to the
    // public: leave this off on every instance outside Infisical's own testing. While off, the
    // product is hidden in the UI and no Infrastructure Management project can be created.
    INTERNAL_INFRA_MANAGEMENT_ENABLED: zodStrBool.default("false")
  })
  .refine(
    (data) => Boolean(data.REDIS_URL) || Boolean(data.REDIS_SENTINEL_HOSTS) || Boolean(data.REDIS_CLUSTER_HOSTS),
    "Either REDIS_URL, REDIS_SENTINEL_HOSTS or REDIS_CLUSTER_HOSTS  must be defined."
  )
  .superRefine((data, ctx) => {
    checkObjectStorageEnv(data, ctx);
    checkSmtpOAuthEnv(data, ctx);
    (
      [
        ["DB_POOL_MIN", "DB_POOL_MAX"],
        ["DB_REPLICA_POOL_MIN", "DB_REPLICA_POOL_MAX"],
        ["AUDIT_LOGS_DB_POOL_MIN", "AUDIT_LOGS_DB_POOL_MAX"]
      ] as const
    ).forEach(([minKey, maxKey]) => {
      if (data[minKey] > data[maxKey]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [minKey],
          message: `${minKey} (${data[minKey]}) must be less than or equal to ${maxKey} (${data[maxKey]}).`
        });
      }
    });
  })
  .transform((data) => ({
    ...data,
    SECRET_SCANNING_STUCK_SCAN_TIMEOUT: getSecretScanningStuckScanTimeout(data),
    SALT_ROUNDS: data.SALT_ROUNDS || data.BCRYPT_SALT_ROUND || 12,
    DB_READ_REPLICAS: data.DB_READ_REPLICAS
      ? databaseReadReplicaSchema.parse(JSON.parse(data.DB_READ_REPLICAS))
      : undefined,
    // Only cloud holds the License Server service key; self-hosted authenticates with a license key.
    isCloud: Boolean(data.LICENSE_SERVER_V2_SERVICE_KEY),
    isSmtpConfigured: Boolean(data.SMTP_HOST),
    isRedisConfigured: Boolean(data.REDIS_URL || data.REDIS_SENTINEL_HOSTS || data.REDIS_CLUSTER_HOSTS),
    isClickHouseConfigured: Boolean(data.CLICKHOUSE_URL),
    isDevelopmentMode: data.NODE_ENV === "development",
    isTestMode: data.NODE_ENV === "test",
    isRotationDevelopmentMode:
      (data.NODE_ENV === "development" && data.ROTATION_DEVELOPMENT_MODE) || data.NODE_ENV === "test",
    isDailyResourceCleanUpDevelopmentMode:
      data.NODE_ENV === "development" && data.DAILY_RESOURCE_CLEAN_UP_DEVELOPMENT_MODE,
    isAcmeDevelopmentMode: data.NODE_ENV === "development" && data.ACME_DEVELOPMENT_MODE,
    azureBlobStorageDevelopmentEndpointUrl:
      data.NODE_ENV !== "production" && data.AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL
        ? removeTrailingSlash(data.AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL)
        : undefined,
    isProductionMode: data.NODE_ENV === "production" || IS_PACKAGED,
    isRateLimitEnabled: resolveRateLimitEnabled({
      override: data.RATE_LIMIT_ENABLED,
      isProductionMode: data.NODE_ENV === "production" || IS_PACKAGED,
      isCloud: Boolean(data.LICENSE_SERVER_V2_SERVICE_KEY)
    }),
    isApiRunModeEnabled: data.INFISICAL_RUN_MODES.includes(RunMode.Api),
    isGeneralWorkerRunModeEnabled: data.INFISICAL_RUN_MODES.includes(RunMode.GeneralWorkers),
    isSecretScanningRunModeEnabled: data.INFISICAL_RUN_MODES.includes(RunMode.SecretScanning),
    isRedisSentinelMode: Boolean(data.REDIS_SENTINEL_HOSTS),
    isOpenApiFullSpec: data.NODE_ENV !== "production" && data.OPENAPI_FULL_SPEC,
    REDIS_SENTINEL_HOSTS: data.REDIS_SENTINEL_HOSTS?.trim()
      ?.split(",")
      .map((el) => {
        const [host, port] = el.trim().split(":");
        return { host: host.trim(), port: Number(port.trim()) };
      }),
    REDIS_CLUSTER_HOSTS: data.REDIS_CLUSTER_HOSTS?.trim()
      ?.split(",")
      .map((el) => {
        const [host, port] = el.trim().split(":");
        return { host: host.trim(), port: Number(port.trim()) };
      }),
    REDIS_READ_REPLICAS: data.REDIS_READ_REPLICAS?.trim()
      ?.split(",")
      .map((el) => {
        const [host, port] = el.trim().split(":");
        return { host: host.trim(), port: Number(port.trim()) };
      }),
    isSecretScanningConfigured:
      Boolean(data.SECRET_SCANNING_GIT_APP_ID) &&
      Boolean(data.SECRET_SCANNING_PRIVATE_KEY) &&
      Boolean(data.SECRET_SCANNING_WEBHOOK_SECRET),
    isSecondaryInstance: Boolean(data.INFISICAL_PRIMARY_INSTANCE_URL),
    isHsmConfigured:
      Boolean(data.HSM_LIB_PATH) && Boolean(data.HSM_PIN) && Boolean(data.HSM_KEY_LABEL) && data.HSM_SLOT !== undefined,
    samlDefaultOrgSlug: data.DEFAULT_SAML_ORG_SLUG,
    SECRET_SCANNING_ORG_WHITELIST: data.SECRET_SCANNING_ORG_WHITELIST?.split(","),
    PARAMS_FOLDER_SECRET_DETECTION_ENABLED: (data.PARAMS_FOLDER_SECRET_DETECTION_PATHS?.length ?? 0) > 0
  }));

// The values an instance admin can override from the admin console are not here: Instance Config Core parses them
// from the process env and serves them through instanceConfigService.getOverridableEnv().
export type TEnvConfig = Readonly<z.infer<typeof envSchema>>;
let envCfg: TEnvConfig;
let originalEnvConfig: TEnvConfig;

export const getConfig = () => envCfg;
export const getOriginalConfig = () => originalEnvConfig;

// cannot import singleton logger directly as it needs config to load various transport
// readFipsSetting is InstanceConfigCoreModule.readFipsSetting bound to a connection; leave it undefined to skip
// initializing cryptography.
export const initEnvConfig = async (
  readFipsSetting?: () => Promise<boolean | null>,
  logger?: CustomLogger
): Promise<TEnvConfig> => {
  const parsedEnv = envSchema.safeParse(process.env);
  if (!parsedEnv.success) {
    (logger ?? console).error("Invalid environment variables. Check the error below");
    (logger ?? console).error(parsedEnv.error.issues);
    process.exit(-1);
  }

  const config = Object.freeze(parsedEnv.data);
  envCfg = Object.freeze(relabelEncryptionKeyEnv(parsedEnv.data, { fipsEnabled: false }));

  if (!originalEnvConfig) {
    originalEnvConfig = config;
  }

  if (readFipsSetting) {
    const fipsEnabled = await crypto.initialize(readFipsSetting);

    await initializePqcSupport();

    if (fipsEnabled) {
      envCfg = Object.freeze(relabelEncryptionKeyEnv(parsedEnv.data, { fipsEnabled }));
    }
  }

  return envCfg;
};

export const getTelemetryConfig = () => {
  const parsedEnv = envSchema.safeParse(process.env);
  if (!parsedEnv.success) {
    // eslint-disable-next-line no-console
    console.error("Invalid environment variables. Check the error below");
    // eslint-disable-next-line no-console
    console.error(parsedEnv.error.issues);
    process.exit(-1);
  }

  return {
    useOtel: parsedEnv.data.OTEL_TELEMETRY_COLLECTION_ENABLED,
    useDataDogTracer: parsedEnv.data.SHOULD_USE_DATADOG_TRACER,
    dropHighCardinalityMeters: parsedEnv.data.OTEL_DROP_HIGH_CARDINALITY_METERS,
    httpInstrumentationEnabled: parsedEnv.data.OTEL_HTTP_INSTRUMENTATION_ENABLED,
    OTEL: {
      otlpURL: parsedEnv.data.OTEL_EXPORT_OTLP_ENDPOINT,
      otlpUser: parsedEnv.data.OTEL_COLLECTOR_BASIC_AUTH_USERNAME,
      otlpPassword: parsedEnv.data.OTEL_COLLECTOR_BASIC_AUTH_PASSWORD,
      otlpPushInterval: parsedEnv.data.OTEL_OTLP_PUSH_INTERVAL,
      exportType: parsedEnv.data.OTEL_EXPORT_TYPE,
      logLevel: parsedEnv.data.OTEL_DIAG_LOG_LEVEL
    },
    TRACER: {
      profiling: parsedEnv.data.DATADOG_PROFILING_ENABLED,
      version: parsedEnv.data.INFISICAL_PLATFORM_VERSION,
      env: parsedEnv.data.DATADOG_ENV,
      service: parsedEnv.data.DATADOG_SERVICE,
      hostname: parsedEnv.data.DATADOG_HOSTNAME
    }
  };
};

export const getDatabaseCredentials = (logger?: CustomLogger) => {
  const parsedEnv = envSchema.safeParse(process.env);
  if (!parsedEnv.success) {
    (logger ?? console).error("Invalid environment variables. Check the error below");
    (logger ?? console).error(parsedEnv.error.issues);
    process.exit(-1);
  }

  return {
    dbConnectionUri: parsedEnv.data.DB_CONNECTION_URI,
    dbRootCert: parsedEnv.data.DB_ROOT_CERT,
    readReplicas: parsedEnv.data.DB_READ_REPLICAS?.map((el) => ({
      dbRootCert: el.DB_ROOT_CERT,
      dbConnectionUri: el.DB_CONNECTION_URI
    })),
    pool: { min: parsedEnv.data.DB_POOL_MIN, max: parsedEnv.data.DB_POOL_MAX },
    replicaPool: { min: parsedEnv.data.DB_REPLICA_POOL_MIN, max: parsedEnv.data.DB_REPLICA_POOL_MAX }
  };
};

export const formatSmtpOAuthConfig = () => {
  if (!envCfg.SMTP_OAUTH_TOKEN_URL || !envCfg.SMTP_OAUTH_CLIENT_ID) return undefined;

  return {
    tokenUrl: envCfg.SMTP_OAUTH_TOKEN_URL,
    clientId: envCfg.SMTP_OAUTH_CLIENT_ID,
    clientSecret: envCfg.SMTP_OAUTH_CLIENT_SECRET,
    scope: envCfg.SMTP_OAUTH_SCOPE,
    refreshToken: envCfg.SMTP_OAUTH_REFRESH_TOKEN
  };
};

const formatSmtpAuth = () => {
  if (!envCfg.SMTP_USERNAME) return undefined;

  // no credential here: route wiring attaches the token source (useOAuthAccessTokens), so a transport built
  // from this config alone can't sign in
  if (formatSmtpOAuthConfig()) return { type: "OAuth2" as const, user: envCfg.SMTP_USERNAME };

  return envCfg.SMTP_PASSWORD ? { user: envCfg.SMTP_USERNAME, pass: envCfg.SMTP_PASSWORD } : undefined;
};

export const formatSmtpConfig = () => {
  const tlsOptions: {
    rejectUnauthorized: boolean;
    ca?: string | string[];
  } = {
    rejectUnauthorized: envCfg.SMTP_TLS_REJECT_UNAUTHORIZED
  };

  if (envCfg.SMTP_CUSTOM_CA_CERT) {
    tlsOptions.ca = Buffer.from(envCfg.SMTP_CUSTOM_CA_CERT, "base64").toString("utf-8");
  }

  return {
    host: envCfg.SMTP_HOST,
    port: envCfg.SMTP_PORT,
    name: envCfg.SMTP_HELO_HOST,
    auth: formatSmtpAuth(),
    secure: envCfg.SMTP_PORT === 465,
    from: `"${envCfg.SMTP_FROM_NAME}" <${envCfg.SMTP_FROM_ADDRESS}>`,
    ignoreTLS: envCfg.SMTP_IGNORE_TLS,
    requireTLS: envCfg.SMTP_REQUIRE_TLS && !envCfg.SMTP_IGNORE_TLS,
    tls: tlsOptions
  };
};
