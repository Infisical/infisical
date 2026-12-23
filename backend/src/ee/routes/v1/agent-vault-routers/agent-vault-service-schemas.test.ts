import { describe, expect, test } from "vitest";
import { z } from "zod";

import { toInlineServiceSummary } from "@app/ee/services/agent-vault-session/agent-vault-session-inline-service-fns";
import { AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE } from "@app/ee/services/agent-vault/agent-vault-credential-schemas";
import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultServiceType
} from "@app/ee/services/agent-vault/agent-vault-enums";
import {
  assertMcpGatewayAvailabilitySupported,
  getAgentVaultServiceType,
  toServiceTypeFields
} from "@app/ee/services/agent-vault/agent-vault-service-type-fns";
import { BadRequestError } from "@app/lib/errors";
import { openApiHidden } from "@app/server/lib/schemas";

import {
  AGENT_VAULT_SERVICE_DESCRIPTION_MESSAGE,
  AgentVaultCreateServiceBodySchema,
  AgentVaultInlineServiceSchema,
  AgentVaultProjectServiceSchema as AgentVaultServiceSchema,
  AgentVaultSessionServicesInputSchema,
  AgentVaultUpdateServiceBodySchema
} from "./agent-vault-schemas";

const postgres = (extra: Record<string, unknown> = {}) => ({
  type: "postgres",
  name: "analytics",
  host: "db.internal",
  database: "app",
  credential: { type: "basic", username: "agent", password: "p" },
  ...extra
});

const messagesOf =
  (schema: typeof AgentVaultCreateServiceBodySchema | typeof AgentVaultUpdateServiceBodySchema) => (input: unknown) => {
    const result = schema.safeParse(input);
    return result.success ? [] : result.error.issues.map((issue) => issue.message);
  };

const createMessages = messagesOf(AgentVaultCreateServiceBodySchema);
const updateMessages = messagesOf(AgentVaultUpdateServiceBodySchema);

describe("database and SSH service request schemas", () => {
  test.each([
    [{ host: "" }, "Enter the server's host name or IP address."],
    [{ host: "a".repeat(254) }, "The host can be at most 253 characters."],
    [{ port: 0 }, "The port must be between 1 and 65535."],
    [{ port: 1.5 }, "The port must be a whole number."],
    [{ database: "" }, "Enter the database to connect to."],
    [{ database: "a".repeat(65) }, "The database name can be at most 64 characters."]
  ])("refuse %o with the same message the service uses", (extra, message) => {
    expect(createMessages(postgres(extra))).toEqual([message]);
  });

  test("an SSH key left to members gets only the service's refusal, not one about the username", () => {
    expect(
      createMessages({
        type: "ssh",
        name: "bastion",
        host: "bastion.internal",
        credential: {
          type: "ssh-key",
          username: "agent",
          privateKey: "key",
          memberProvidedFields: ["credential-username"]
        }
      })
    ).toEqual([]);
  });

  test("an update to a database service can't send a null database or TLS", () => {
    expect(updateMessages({ type: "postgres", database: null })).toEqual([
      "A PostgreSQL service always has a database. Send its name, or leave 'database' out to keep it."
    ]);
    expect(updateMessages({ type: "mysql", tls: null })).toEqual([
      "Send the TLS settings to change, or leave 'tls' out to keep them. To turn TLS off, send 'tls': { 'enabled': false }."
    ]);
  });

  test("an update to an SSH service takes back the null database and TLS it reads", () => {
    expect(updateMessages({ type: "ssh", port: 2222, database: null, tls: null })).toEqual([]);
  });

  test("a Redis service takes TLS but no database, and can't send a null TLS", () => {
    const redis = {
      type: "redis",
      name: "cache",
      host: "cache.internal",
      credential: { type: "basic", username: "default" }
    };
    expect(createMessages({ ...redis, tls: { enabled: false } })).toEqual([]);
    expect(AgentVaultCreateServiceBodySchema.parse(redis)).not.toHaveProperty("database");
    expect(updateMessages({ type: "redis", database: null })).toEqual([]);
    expect(updateMessages({ type: "redis", tls: null })).toEqual([
      "Send the TLS settings to change, or leave 'tls' out to keep them. To turn TLS off, send 'tls': { 'enabled': false }."
    ]);
  });

  test("CockroachDB and ClickHouse services need a database", () => {
    expect(createMessages(postgres({ type: "cockroachdb", database: undefined }))).toEqual(["Required"]);
    expect(createMessages(postgres({ type: "clickhouse", port: 8123, database: undefined }))).toEqual(["Required"]);
    expect(updateMessages({ type: "cockroachdb", database: null })).toEqual([
      "A CockroachDB service always has a database. Send its name, or leave 'database' out to keep it."
    ]);
  });

  test("a ClickHouse service takes a native port, and an update can remove it with null", () => {
    expect(createMessages(postgres({ type: "clickhouse", nativePort: 9000 }))).toEqual([
      "Set the ClickHouse HTTP port: usually 8443 with TLS, or 8123 without."
    ]);
    expect(createMessages(postgres({ type: "clickhouse", port: 8443, nativePort: 9440 }))).toEqual([]);
    expect(createMessages(postgres({ type: "clickhouse", port: 8443, nativePort: 70000 }))).toEqual([
      "The port must be between 1 and 65535."
    ]);
    expect(updateMessages({ type: "clickhouse", nativePort: null })).toEqual([]);
    expect(AgentVaultUpdateServiceBodySchema.parse({ type: "clickhouse", nativePort: null })).toHaveProperty(
      "nativePort",
      null
    );
  });

  test("only a ClickHouse service documents a native port; the others take it hidden so the service refuses it", () => {
    expect(createMessages(postgres({ nativePort: 9000 }))).toEqual([]);
    expect(AgentVaultCreateServiceBodySchema.parse(postgres({ nativePort: 9000 }))).toHaveProperty("nativePort", 9000);
  });

  test.each([
    ["", undefined],
    ["   ", undefined],
    [null, null]
  ])("an SSH key update reads the certificate %j as %j", (certificate, expected) => {
    const parsed = AgentVaultUpdateServiceBodySchema.parse({
      type: "ssh",
      credential: { type: "ssh-key", certificate }
    }) as { credential: { certificate?: string | null } };
    expect(parsed.credential.certificate).toBe(expected);
  });
});

const httpService = (extra: Record<string, unknown> = {}) => ({
  type: "http",
  name: "datadog",
  hostPattern: "api.datadoghq.com",
  credential: { type: "passthrough" },
  ...extra
});

const mcpService = (extra: Record<string, unknown> = {}) => ({
  type: "mcp",
  name: "linear",
  serverUrl: "https://mcp.linear.app/mcp",
  transport: "streamable-http",
  credential: { type: "bearer", value: "lin_api_token" },
  ...extra
});

const createIssues = (body: unknown) => {
  const result = AgentVaultCreateServiceBodySchema.safeParse(body);
  return result.success ? [] : result.error.issues;
};

describe("service description", () => {
  test("is optional on create for both service types, trimmed, and a blank one is none", () => {
    const descriptionOf = (body: unknown) => AgentVaultCreateServiceBodySchema.parse(body).description;
    expect(descriptionOf(httpService({ description: "  Read metrics for the US5 site  " }))).toBe(
      "Read metrics for the US5 site"
    );
    expect(descriptionOf(mcpService({ description: "Issues for the platform team" }))).toBe(
      "Issues for the platform team"
    );
    expect(descriptionOf(mcpService({ description: "   " }))).toBeNull();
    expect(descriptionOf(httpService())).toBeUndefined();
  });

  test("refuses one that is too long, breaks a line, or hides characters", () => {
    expect(createIssues(httpService({ description: "x".repeat(257) }))).toEqual([
      expect.objectContaining({ path: ["description"], message: "A description can be at most 256 characters" })
    ]);
    // Refused once, by the rule every Agent Vault description shares.
    expect(createIssues(httpService({ description: "line\nbreak" }))).toEqual([
      expect.objectContaining({ path: ["description"], message: AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE })
    ]);
    ["zero\u{200B}width", "text\u{202E}direction", "hidden\u{E0041}tag"].forEach((description) =>
      expect(createIssues(mcpService({ description }))).toEqual([
        expect.objectContaining({ path: ["description"], message: AGENT_VAULT_SERVICE_DESCRIPTION_MESSAGE })
      ])
    );
  });

  test("keeps a zero-width joiner, which emoji and several scripts need", () => {
    expect(createIssues(httpService({ description: "Paged on call \u{1F469}\u{200D}\u{1F4BB}" }))).toEqual([]);
  });

  test("on update, null or a blank one removes it, and it is an update on its own", () => {
    const update = (body: unknown) => AgentVaultUpdateServiceBodySchema.parse(body).description;
    expect(update({ type: "http", description: null })).toBeNull();
    expect(update({ type: "mcp", description: "" })).toBeNull();
    expect(update({ type: "mcp", description: "Docs search" })).toBe("Docs search");
    expect(AgentVaultUpdateServiceBodySchema.safeParse({ type: "http" }).success).toBe(false);
  });

  test("database and SSH services take one too", () => {
    expect(AgentVaultCreateServiceBodySchema.parse(postgres({ description: "Read-only analytics" })).description).toBe(
      "Read-only analytics"
    );
    expect(AgentVaultUpdateServiceBodySchema.parse({ type: "ssh", description: null }).description).toBeNull();
  });
});

const TLS = { enabled: true, verify: true, ca: undefined };

const BEARER = { type: AgentVaultCredentialType.Bearer, headerName: "Authorization", headerPrefix: "Bearer" };
const BASIC = { type: AgentVaultCredentialType.Basic };
const SSH_KEY = { type: AgentVaultCredentialType.SshKey, hasCertificate: false };

// What each type keeps, stored as it is in a row, with every other type's columns set the way the database leaves them.
const STORED_TYPES = [
  {
    type: AgentVaultServiceType.Http,
    config: {},
    hostPattern: "api.example.com",
    allowedMethods: ["GET"],
    allowedPathPrefixes: ["/v1"],
    credential: { type: AgentVaultCredentialType.Passthrough },
    fields: ["hostPattern", "allowedMethods", "allowedPathPrefixes", "responseMasking"],
    bundleFields: ["customHeaders", "substitutions"],
    inlineFields: ["customHeaders", "substitutions"]
  },
  {
    type: AgentVaultServiceType.Mcp,
    config: { serverUrl: "https://mcp.example.com/mcp", transport: AgentVaultMcpTransport.StreamableHttp },
    hostPattern: "mcp.example.com",
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: BEARER,
    fields: ["serverUrl", "transport", "hostPattern", "allowedTools", "responseMasking"],
    bundleFields: ["customHeaders"],
    inlineFields: ["customHeaders"]
  },
  {
    type: AgentVaultServiceType.Postgres,
    config: { host: "db.internal", port: 5432, database: "app", tls: TLS },
    hostPattern: null,
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: BASIC,
    fields: ["host", "port", "database", "tls"],
    bundleFields: ["availableThroughMcpGateways"],
    inlineFields: []
  },
  {
    type: AgentVaultServiceType.Mysql,
    config: { host: "db.internal", port: 3306, database: "app", tls: TLS },
    hostPattern: null,
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: BASIC,
    fields: ["host", "port", "database", "tls"],
    bundleFields: [],
    inlineFields: []
  },
  {
    type: AgentVaultServiceType.Ssh,
    config: { host: "bastion.internal", port: 22 },
    hostPattern: null,
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: SSH_KEY,
    fields: ["host", "port"],
    bundleFields: [],
    inlineFields: []
  },
  {
    type: AgentVaultServiceType.Redis,
    config: { host: "cache.internal", port: 6379, tls: TLS },
    hostPattern: null,
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: BASIC,
    fields: ["host", "port", "tls"],
    bundleFields: [],
    inlineFields: []
  },
  {
    type: AgentVaultServiceType.Cockroachdb,
    config: { host: "crdb.internal", port: 26257, database: "app", tls: TLS },
    hostPattern: null,
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: BASIC,
    fields: ["host", "port", "database", "tls"],
    bundleFields: ["availableThroughMcpGateways"],
    inlineFields: []
  },
  {
    type: AgentVaultServiceType.Clickhouse,
    config: { host: "ch.internal", port: 8123, nativePort: 9000, database: "default", tls: TLS },
    hostPattern: null,
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: BASIC,
    fields: ["host", "port", "nativePort", "database", "tls"],
    bundleFields: [],
    inlineFields: []
  }
];

const keysOf = (value: unknown) => Object.keys(value as object).sort();

const bundleService = (extra: Record<string, unknown>) => ({
  id: "00000000-0000-4000-8000-000000000001",
  accessBundles: [],
  name: "service",
  description: null,
  allowedTools: null,
  customHeaders: [],
  substitutions: [],
  variableReferences: [],
  // Only a PostgreSQL or CockroachDB service's response keeps it.
  availableThroughMcpGateways: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...extra
});

describe("service responses", () => {
  test.each(STORED_TYPES)(
    "a bundle $type service carries only its own fields",
    ({ fields, bundleFields, inlineFields: _, credential, ...row }) => {
      const parsed = AgentVaultServiceSchema.parse(
        bundleService({
          ...toServiceTypeFields(row),
          credential: { ...credential, memberProvidedFields: [] }
        })
      );
      expect(keysOf(parsed)).toEqual(
        [
          "id",
          "accessBundles",
          "name",
          "description",
          "type",
          ...fields,
          ...bundleFields,
          "credential",
          "variableReferences",
          "createdAt",
          "updatedAt"
        ].sort()
      );
    }
  );

  test.each(STORED_TYPES)(
    "a session's own $type service carries only its own fields",
    ({ fields, bundleFields: _, inlineFields, credential, ...row }) => {
      const parsed = AgentVaultInlineServiceSchema.parse(
        toInlineServiceSummary({
          ...row,
          id: "00000000-0000-4000-8000-000000000001",
          projectId: "project-1",
          sessionId: "session-1",
          position: 0,
          availableThroughMcpGateways: true,
          allowedTools: null,
          memberProvidedFields: null,
          secretsDeletedAt: null,
          name: "service",
          credentialType: credential.type,
          credentialConfig: credential,
          customHeaders: [],
          substitutions: [],
          createdAt: new Date(),
          updatedAt: new Date()
        })
      );
      expect(keysOf(parsed)).toEqual(
        ["id", "name", "description", "type", ...fields, ...inlineFields, "credential"].sort()
      );
    }
  );

  test("a database service returns no custom headers or substitutions", () => {
    const postgresFields = toServiceTypeFields(STORED_TYPES[2]);
    const parsed = AgentVaultServiceSchema.parse(
      bundleService({
        ...postgresFields,
        credential: { type: AgentVaultCredentialType.Basic, memberProvidedFields: [] },
        customHeaders: [{ id: "00000000-0000-4000-8000-000000000003", name: "X-Team", prefix: "" }],
        substitutions: [{ id: "00000000-0000-4000-8000-000000000004", placeholder: "FAKE", surfaces: ["header"] }]
      })
    );
    expect(parsed).not.toHaveProperty("customHeaders");
    expect(parsed).not.toHaveProperty("substitutions");

    const inline = AgentVaultInlineServiceSchema.parse({
      id: "00000000-0000-4000-8000-000000000001",
      name: "analytics",
      description: null,
      ...postgresFields,
      credential: BASIC,
      customHeaders: [{ name: "X-Team", prefix: "" }],
      substitutions: [{ placeholder: "FAKE", surfaces: ["header"] }]
    });
    expect(inline).not.toHaveProperty("customHeaders");
    expect(inline).not.toHaveProperty("substitutions");
  });

  test("an MCP service returns custom headers but no substitutions", () => {
    const parsed = AgentVaultServiceSchema.parse(
      bundleService({
        ...toServiceTypeFields(STORED_TYPES[1]),
        credential: { ...BEARER, memberProvidedFields: [] },
        substitutions: [{ id: "00000000-0000-4000-8000-000000000004", placeholder: "FAKE", surfaces: ["header"] }]
      })
    );
    expect(parsed).toHaveProperty("customHeaders", []);
    expect(parsed).not.toHaveProperty("substitutions");
  });

  test.each([
    [AgentVaultServiceType.Http, { ...SSH_KEY }],
    [AgentVaultServiceType.Mcp, { type: AgentVaultCredentialType.Passthrough }],
    [AgentVaultServiceType.Mcp, { ...BASIC }],
    [AgentVaultServiceType.Postgres, { ...BEARER }],
    [AgentVaultServiceType.Mysql, { ...SSH_KEY }],
    [AgentVaultServiceType.Ssh, { type: AgentVaultCredentialType.Passthrough }],
    [AgentVaultServiceType.Redis, { ...SSH_KEY }],
    [AgentVaultServiceType.Cockroachdb, { ...BEARER }],
    [AgentVaultServiceType.Clickhouse, { type: AgentVaultCredentialType.Passthrough }]
  ])("a bundle %s service refuses a %o credential", (type, credential) => {
    const row = STORED_TYPES.find((stored) => stored.type === type)!;
    const result = AgentVaultServiceSchema.safeParse(
      bundleService({
        ...toServiceTypeFields(row),
        credential: { memberProvidedFields: [], grantedScopes: [], requiredScopes: [], ...credential }
      })
    );
    expect(result.success).toBe(false);
  });

  test.each([
    [AgentVaultServiceType.Http, SSH_KEY],
    [AgentVaultServiceType.Mcp, BASIC],
    [AgentVaultServiceType.Mcp, { type: AgentVaultCredentialType.Passthrough }],
    [AgentVaultServiceType.Postgres, BEARER],
    [AgentVaultServiceType.Ssh, BEARER],
    [AgentVaultServiceType.Redis, SSH_KEY],
    [AgentVaultServiceType.Clickhouse, BEARER]
  ])("a session's own %s service refuses a %o credential", (type, credential) => {
    const row = STORED_TYPES.find((stored) => stored.type === type)!;
    const result = AgentVaultInlineServiceSchema.safeParse({
      id: "00000000-0000-4000-8000-000000000001",
      name: "service",
      description: null,
      ...toServiceTypeFields(row),
      credential,
      customHeaders: [],
      substitutions: []
    });
    expect(result.success).toBe(false);
  });

  test("a session's own service with a credential its type doesn't take is refused before the response", () => {
    expect(() =>
      toInlineServiceSummary({
        ...STORED_TYPES[2],
        id: "00000000-0000-4000-8000-000000000001",
        projectId: "project-1",
        sessionId: "session-1",
        position: 0,
        availableThroughMcpGateways: true,
        allowedTools: null,
        memberProvidedFields: null,
        secretsDeletedAt: null,
        name: "service",
        description: null,
        credentialType: AgentVaultCredentialType.Bearer,
        credentialConfig: BEARER,
        customHeaders: [],
        substitutions: [],
        createdAt: new Date(),
        updatedAt: new Date()
      })
    ).toThrow("has a credential its type doesn't support");
  });

  test("another type's fields are left off the wire", () => {
    const parsed = AgentVaultInlineServiceSchema.parse({
      id: "00000000-0000-4000-8000-000000000001",
      name: "bastion",
      description: null,
      type: AgentVaultServiceType.Ssh,
      host: "bastion.internal",
      port: 22,
      hostPattern: null,
      serverUrl: null,
      database: null,
      tls: null,
      allowedMethods: null,
      credential: SSH_KEY,
      customHeaders: [],
      substitutions: []
    });
    expect(parsed).not.toHaveProperty("hostPattern");
    expect(parsed).not.toHaveProperty("database");
    expect(parsed).not.toHaveProperty("allowedMethods");
  });
});

describe("a service's hook", () => {
  test("is named on create and update, and null on update removes it", () => {
    expect(
      AgentVaultCreateServiceBodySchema.parse(httpService({ hook: { name: "approvals", paths: ["/charges/"] } }))
    ).toHaveProperty("hook", { name: "approvals", paths: ["/charges"] });
    expect(AgentVaultUpdateServiceBodySchema.parse({ type: "http", hook: null })).toHaveProperty("hook", null);
  });

  test("a hook sent by URL and signing secret is refused", () => {
    const hook = { url: "https://hooks.example.com/agent-vault", signingSecret: "s".repeat(32) };
    expect(AgentVaultCreateServiceBodySchema.safeParse(httpService({ hook })).success).toBe(false);
  });

  test("a read carries the hook and its narrowing, and leaves the field out when the caller can't read hooks", () => {
    const row = toServiceTypeFields(STORED_TYPES[0]);
    const hook = { id: "00000000-0000-4000-8000-0000000000aa", name: "approvals", methods: ["POST"] };
    const withHook = AgentVaultServiceSchema.parse(
      bundleService({ ...row, credential: { type: AgentVaultCredentialType.Passthrough }, hook })
    );
    expect(withHook).toHaveProperty("hook", hook);
    const without = AgentVaultServiceSchema.parse(
      bundleService({ ...row, credential: { type: AgentVaultCredentialType.Passthrough } })
    );
    expect(without).not.toHaveProperty("hook");
  });
});

const CREDENTIAL_REFERENCE = {
  variableId: "00000000-0000-4000-8000-000000000005",
  key: "DB_PASSWORD",
  field: "credential-value"
};
const CUSTOM_HEADER_REFERENCE = {
  variableId: "00000000-0000-4000-8000-000000000005",
  key: "TEAM",
  field: "custom-header",
  customHeaderId: "00000000-0000-4000-8000-000000000003"
};
const SUBSTITUTION_REFERENCE = {
  variableId: "00000000-0000-4000-8000-000000000005",
  key: "TOKEN",
  field: "substitution",
  substitutionId: "00000000-0000-4000-8000-000000000004"
};

describe("a service's variable references", () => {
  test.each([
    [AgentVaultServiceType.Http, [CREDENTIAL_REFERENCE, CUSTOM_HEADER_REFERENCE, SUBSTITUTION_REFERENCE], []],
    [AgentVaultServiceType.Mcp, [CREDENTIAL_REFERENCE, CUSTOM_HEADER_REFERENCE], [SUBSTITUTION_REFERENCE]],
    [AgentVaultServiceType.Postgres, [CREDENTIAL_REFERENCE], [CUSTOM_HEADER_REFERENCE, SUBSTITUTION_REFERENCE]],
    [AgentVaultServiceType.Mysql, [CREDENTIAL_REFERENCE], [CUSTOM_HEADER_REFERENCE, SUBSTITUTION_REFERENCE]],
    [AgentVaultServiceType.Ssh, [CREDENTIAL_REFERENCE], [CUSTOM_HEADER_REFERENCE, SUBSTITUTION_REFERENCE]],
    [AgentVaultServiceType.Redis, [CREDENTIAL_REFERENCE], [CUSTOM_HEADER_REFERENCE, SUBSTITUTION_REFERENCE]],
    [AgentVaultServiceType.Cockroachdb, [CREDENTIAL_REFERENCE], [CUSTOM_HEADER_REFERENCE, SUBSTITUTION_REFERENCE]],
    [AgentVaultServiceType.Clickhouse, [CREDENTIAL_REFERENCE], [CUSTOM_HEADER_REFERENCE, SUBSTITUTION_REFERENCE]]
  ])("a %s service lists only the kinds it can store", (type, kept, refused) => {
    const row = STORED_TYPES.find((stored) => stored.type === type)!;
    const parse = (variableReferences: unknown[]) =>
      AgentVaultServiceSchema.safeParse(
        bundleService({
          ...toServiceTypeFields(row),
          credential: { ...row.credential, memberProvidedFields: [] },
          variableReferences
        })
      );
    expect(parse(kept).success).toBe(true);
    refused.forEach((reference) => expect(parse([reference]).success).toBe(false));
  });
});

const titleOf = (schema: z.ZodTypeAny) => (JSON.parse(schema.description ?? "{}") as { title?: string }).title;

const unwrap = (schema: z.ZodTypeAny): z.ZodTypeAny => {
  if (schema instanceof z.ZodOptional) return unwrap(schema.unwrap() as z.ZodTypeAny);
  if (schema instanceof z.ZodEffects) return unwrap(schema.innerType() as z.ZodTypeAny);
  return schema;
};

// The title of each credential type an option documents, keyed by credential type.
const credentialTitlesOf = (union: z.ZodTypeAny, type: AgentVaultServiceType) => {
  const option = (unwrap(union) as unknown as { options: z.ZodObject<z.ZodRawShape>[] }).options.find(
    (candidate) => (candidate.shape.type as z.ZodLiteral<string>).value === type
  )!;
  const credential = unwrap(option.shape.credential as z.ZodTypeAny);
  const arms =
    credential instanceof z.ZodDiscriminatedUnion
      ? (credential.options as z.ZodObject<z.ZodRawShape>[])
      : [credential as z.ZodObject<z.ZodRawShape>];
  return Object.fromEntries(
    arms
      .filter((arm) => !(JSON.parse(arm.description ?? "{}") as { "x-hidden"?: boolean })["x-hidden"])
      .map((arm) => [(arm.shape.type as z.ZodLiteral<string>).value, titleOf(arm)])
  );
};

describe("credential titles", () => {
  test.each(Object.values(AgentVaultServiceType))(
    "a %s service's response names each credential as its create request does",
    (type) => {
      const requested = credentialTitlesOf(AgentVaultCreateServiceBodySchema, type);
      const returned = credentialTitlesOf(AgentVaultServiceSchema, type);
      Object.entries(returned).forEach(([credentialType, title]) => {
        if (credentialType in requested) expect(title).toBe(requested[credentialType]);
      });
      const inline = credentialTitlesOf(AgentVaultInlineServiceSchema, type);
      Object.entries(inline).forEach(([credentialType, title]) => expect(title).toBe(returned[credentialType]));
    }
  );

  test("a basic credential is Basic Auth for HTTP and Username and Password for a database or SSH", () => {
    expect(credentialTitlesOf(AgentVaultServiceSchema, AgentVaultServiceType.Http).basic).toBe("Basic Auth");
    [
      AgentVaultServiceType.Postgres,
      AgentVaultServiceType.Mysql,
      AgentVaultServiceType.Ssh,
      AgentVaultServiceType.Redis,
      AgentVaultServiceType.Cockroachdb,
      AgentVaultServiceType.Clickhouse
    ].forEach((type) => expect(credentialTitlesOf(AgentVaultServiceSchema, type).basic).toBe("Username and Password"));
  });
});

describe("an OAuth credential from an OAuth variable", () => {
  const VARIABLE_ID = "00000000-0000-4000-8000-000000000077";
  const http = (credential: Record<string, unknown>) => ({
    type: "http",
    name: "gdrive",
    hostPattern: "www.googleapis.com",
    credential
  });
  const mcp = (credential: Record<string, unknown>) => ({
    type: "mcp",
    name: "drive",
    serverUrl: "https://mcp.example.com/mcp",
    transport: "streamable-http",
    credential
  });

  test("an HTTP or MCP service takes one by key, on create and update", () => {
    expect(createMessages(http({ type: "oauth", variable: "GDRIVE_U123" }))).toEqual([]);
    expect(createMessages(mcp({ type: "oauth", variable: "GDRIVE_U123" }))).toEqual([]);
    expect(updateMessages({ type: "http", credential: { type: "oauth", variable: "GDRIVE_U123" } })).toEqual([]);
  });

  test("a variable can't be sent with a sign-in, members' sign-ins or a client", () => {
    expect(
      createMessages(
        mcp({ type: "oauth", variable: "GDRIVE_U123", authorizationId: "00000000-0000-4000-8000-000000000001" })
      )
    ).toEqual(["Send either 'variable' or 'authorizationId', not both."]);
    expect(
      createMessages(mcp({ type: "oauth", variable: "GDRIVE_U123", memberProvidedFields: ["credential-value"] }))
    ).toEqual(["Send either 'variable' or memberProvidedFields: an OAuth variable's sign-in is shared."]);
    expect(createMessages(mcp({ type: "oauth", variable: "GDRIVE_U123", clientId: "client-1" }))).toEqual([
      "Leave 'clientId' out: the OAuth variable holds its own provider, client and tokens."
    ]);
    expect(createMessages(http({ type: "oauth", variable: "not a key" }))).not.toEqual([]);
  });

  test("an HTTP service's response carries the variable and its status", () => {
    const parsed = AgentVaultServiceSchema.parse(
      bundleService({
        ...toServiceTypeFields(STORED_TYPES[0]),
        credential: {
          type: AgentVaultCredentialType.OAuth,
          source: "variable",
          memberProvidedFields: [],
          variable: { id: VARIABLE_ID, key: "GDRIVE_U123" },
          status: "not-connected",
          grantedScopes: [],
          requiredScopes: []
        }
      })
    );
    expect(parsed).toMatchObject({ credential: { source: "variable", variable: { key: "GDRIVE_U123" } } });
    expect(parsed).not.toHaveProperty("credential.issuer");
  });

  test("a session's own service takes a variable or tokens, and returns neither token", () => {
    const parsed = AgentVaultInlineServiceSchema.parse({
      id: "00000000-0000-4000-8000-000000000001",
      name: "gdrive",
      description: null,
      ...toServiceTypeFields(STORED_TYPES[0]),
      customHeaders: [],
      substitutions: [],
      credential: { type: AgentVaultCredentialType.OAuth, source: "inline", issuer: "https://accounts.google.com" }
    });
    expect(parsed).toHaveProperty("credential", {
      type: AgentVaultCredentialType.OAuth,
      source: "inline",
      issuer: "https://accounts.google.com"
    });
  });
});

describe("an OAuth credential the service signs in with itself", () => {
  const http = (credential: Record<string, unknown>) => ({
    type: "http",
    name: "gdrive",
    hostPattern: "www.googleapis.com",
    credential
  });
  const mcp = (credential: Record<string, unknown>) => ({
    type: "mcp",
    name: "drive",
    serverUrl: "https://mcp.example.com/mcp",
    transport: "streamable-http",
    credential
  });
  const manual = {
    type: "oauth",
    authorizationEndpoint: "https://accounts.example.com/authorize",
    tokenEndpoint: "https://accounts.example.com/token",
    clientId: "client-1",
    scopes: ["drive.readonly"]
  };

  test("takes a provider to discover, or one set up by hand with tokens", () => {
    expect(createMessages(http({ type: "oauth", serverUrl: "https://accounts.example.com" }))).toEqual([]);
    expect(createMessages(http(manual))).toEqual([]);
    expect(
      createMessages(http({ ...manual, accessToken: "at", refreshToken: "rt", expiresAt: "2027-01-01T00:00:00.000Z" }))
    ).toEqual([]);
    expect(createMessages(mcp({ type: "oauth", scopes: ["read"] }))).toEqual([]);
  });

  test("refuses a refresh token or expiry without the access token", () => {
    expect(createMessages(http({ ...manual, refreshToken: "rt" }))).toEqual([
      "Send 'accessToken' with 'refreshToken'."
    ]);
    expect(createMessages(http({ ...manual, expiresAt: "2027-01-01T00:00:00.000Z" }))).toEqual([
      "Send 'accessToken' with 'expiresAt'."
    ]);
  });

  test("refuses settings and tokens beside a variable or an authorization", () => {
    expect(
      createMessages(http({ type: "oauth", variable: "GDRIVE_U123", serverUrl: "https://a.example.com" }))
    ).toEqual(["Leave 'serverUrl' out: the OAuth variable holds its own provider, client and tokens."]);
    expect(
      createMessages(mcp({ type: "oauth", authorizationId: "00000000-0000-4000-8000-000000000001", accessToken: "at" }))
    ).toEqual(["Leave 'accessToken' out: the authorization holds the settings and tokens it was signed in with."]);
  });

  test("takes settings for members' sign-ins, but not tokens or a redirect URI", () => {
    const member = { type: "oauth", memberProvidedFields: ["credential-value"] };
    expect(createMessages(mcp({ ...member, scopes: ["read"] }))).toEqual([]);
    expect(createMessages(http({ ...manual, ...member }))).toEqual([]);
    expect(createMessages(http({ ...manual, ...member, accessToken: "at" }))).toEqual([
      "Leave 'accessToken' out: each member signs in with their own account. To import tokens for the service itself, also send memberProvidedFields as an empty list."
    ]);
    expect(
      createMessages(http({ ...manual, ...member, redirectUri: "https://app.example.com/oauth/callback" }))
    ).toEqual([
      "Leave 'redirectUri' out: members sign in from the Infisical dashboard, which always finishes on Infisical's own callback page."
    ]);
  });

  test("refuses registration for the service's own sign-in, which leaves clientId out instead", () => {
    expect(createMessages(mcp({ type: "oauth", registration: "dynamic" }))).toEqual([
      "Leave 'registration' out. To register a client at each sign-in, leave out 'clientId', or send it as null."
    ]);
    // Without memberProvidedFields an update may be changing the members' client, which the service tells apart.
    expect(updateMessages({ type: "mcp", credential: { type: "oauth", registration: "dynamic" } })).toEqual([]);
  });

  test("an update clears a setting with null, and a create can't", () => {
    expect(
      updateMessages({ type: "http", credential: { type: "oauth", resource: null, clientId: null, issuer: null } })
    ).toEqual([]);
    expect(createMessages(http({ ...manual, resource: null }))).not.toEqual([]);
  });

  test("the response carries the settings the service signs in with", () => {
    const parsed = AgentVaultServiceSchema.parse(
      bundleService({
        ...toServiceTypeFields(STORED_TYPES[0]),
        credential: {
          type: AgentVaultCredentialType.OAuth,
          source: "service",
          memberProvidedFields: [],
          status: "not-connected",
          grantedScopes: [],
          requiredScopes: [],
          settings: {
            serverUrl: "https://accounts.example.com",
            issuer: null,
            authorizationEndpoint: null,
            tokenEndpoint: null,
            clientId: null,
            registration: "dynamic",
            tokenEndpointAuthMethod: null,
            scopes: ["drive.readonly"],
            resource: null,
            clientName: null,
            redirectUri: null
          }
        }
      })
    );
    expect(parsed).toMatchObject({
      credential: { status: "not-connected", settings: { serverUrl: "https://accounts.example.com" } }
    });
  });
});

describe("a service's availability through MCP gateways", () => {
  const cockroach = (extra: Record<string, unknown> = {}) => postgres({ type: "cockroachdb", ...extra });
  const otherTypes = [
    httpService(),
    mcpService(),
    postgres({ type: "mysql" }),
    postgres({ type: "clickhouse", port: 8123 }),
    { type: "redis", name: "cache", host: "cache.internal", credential: { type: "basic", username: "default" } },
    { type: "ssh", name: "bastion", host: "bastion.internal", credential: { type: "basic", username: "agent" } }
  ];
  const fieldDocs = (schema: z.ZodTypeAny, type: string, field: string) => {
    const options = (schema instanceof z.ZodEffects ? schema.innerType() : schema) as z.ZodDiscriminatedUnion<
      "type",
      z.ZodDiscriminatedUnionOption<"type">[]
    >;
    return (options.optionsMap.get(type)?.shape as z.ZodRawShape | undefined)?.[field]?.description;
  };

  test.each([postgres, cockroach])(
    "is taken on create and update by a %# database, and left out by default",
    (make) => {
      const { type } = make();
      expect(AgentVaultCreateServiceBodySchema.parse(make())).not.toHaveProperty("availableThroughMcpGateways");
      expect(AgentVaultCreateServiceBodySchema.parse(make({ availableThroughMcpGateways: false }))).toHaveProperty(
        "availableThroughMcpGateways",
        false
      );
      expect(AgentVaultUpdateServiceBodySchema.parse({ type, availableThroughMcpGateways: false })).toHaveProperty(
        "availableThroughMcpGateways",
        false
      );
      expect(fieldDocs(AgentVaultCreateServiceBodySchema, type, "availableThroughMcpGateways")).not.toBe(
        openApiHidden()
      );
      expect(fieldDocs(AgentVaultUpdateServiceBodySchema, type, "availableThroughMcpGateways")).not.toBe(
        openApiHidden()
      );
    }
  );

  test.each(otherTypes)("is accepted hidden from a $type service so the service refuses it by name", (body) => {
    expect(AgentVaultCreateServiceBodySchema.parse({ ...body, availableThroughMcpGateways: false })).toHaveProperty(
      "availableThroughMcpGateways",
      false
    );
    expect(
      AgentVaultUpdateServiceBodySchema.parse({ type: body.type, availableThroughMcpGateways: true })
    ).toHaveProperty("availableThroughMcpGateways", true);
    expect(fieldDocs(AgentVaultCreateServiceBodySchema, body.type, "availableThroughMcpGateways")).toBe(
      openApiHidden()
    );
    expect(fieldDocs(AgentVaultUpdateServiceBodySchema, body.type, "availableThroughMcpGateways")).toBe(
      openApiHidden()
    );
  });

  test.each(otherTypes.map((body) => body.type))("is refused by name on a %s service", (type) => {
    const definition = getAgentVaultServiceType(type);
    expect(() => assertMcpGatewayAvailabilitySupported(definition, false)).toThrow(BadRequestError);
    expect(() => assertMcpGatewayAvailabilitySupported(definition, true)).toThrow(
      "doesn't take 'availableThroughMcpGateways'. It applies only to PostgreSQL and CockroachDB services"
    );
    expect(() => assertMcpGatewayAvailabilitySupported(definition, undefined)).not.toThrow();
  });

  test.each([AgentVaultServiceType.Postgres, AgentVaultServiceType.Cockroachdb])(
    "is not refused on a %s service",
    (type) => {
      expect(() => assertMcpGatewayAvailabilitySupported(getAgentVaultServiceType(type), false)).not.toThrow();
    }
  );

  test("a service sent with a session never takes it", () => {
    const [inline] = AgentVaultSessionServicesInputSchema.parse([postgres({ availableThroughMcpGateways: false })]);
    expect(inline).not.toHaveProperty("availableThroughMcpGateways");
  });

  test("a read returns it for a PostgreSQL or CockroachDB service only", () => {
    const read = (type: AgentVaultServiceType) =>
      AgentVaultServiceSchema.parse(
        bundleService({
          ...toServiceTypeFields(STORED_TYPES.find((stored) => stored.type === type)!),
          credential: { type: AgentVaultCredentialType.Basic, memberProvidedFields: [] },
          availableThroughMcpGateways: false
        })
      );
    expect(read(AgentVaultServiceType.Postgres)).toHaveProperty("availableThroughMcpGateways", false);
    expect(read(AgentVaultServiceType.Cockroachdb)).toHaveProperty("availableThroughMcpGateways", false);
    expect(read(AgentVaultServiceType.Mysql)).not.toHaveProperty("availableThroughMcpGateways");
  });
});
