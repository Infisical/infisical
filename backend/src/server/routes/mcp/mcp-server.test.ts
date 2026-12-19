import { createMcpHandler } from "@modelcontextprotocol/server";

import { ProjectType } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { DynamicSecretStatus } from "@app/ee/services/dynamic-secret/dynamic-secret-types";
import { OauthScope } from "@app/lib/auth/oauth-scopes";
import { TConcurrencySlot } from "@app/lib/concurrency/concurrency-limiter";
import { BadRequestError, ServerBusyError } from "@app/lib/errors";

import { createMcpServer } from "./mcp-server";

vi.mock("@app/lib/request-context/oauth-delegation", () => ({ isScopeNarrowedRequest: () => true }));

type TJsonSchema = { description?: string; properties?: Record<string, TJsonSchema> };
type TToolResult = { isError?: boolean; content: { text: string }[] };

// Only the services a test passes, plus audit logs and analytics, exist, so a tool that reaches any other fails.
const callMcp = async <T>(
  scopes: OauthScope[],
  method: string,
  params?: Record<string, unknown>,
  services: Record<string, unknown> = {},
  readLimits: {
    secretReadSlot?: TConcurrencySlot;
    secretsOrgBudget?: { check: () => Promise<void>; charge: () => void };
  } = {}
) => {
  const secretReadSlot: TConcurrencySlot = readLimits.secretReadSlot ?? ((work) => work(() => {}));
  const secretsOrgBudget = readLimits.secretsOrgBudget ?? { check: vi.fn(), charge: vi.fn() };
  const server = {
    secretReadSlot: () => secretReadSlot,
    secretsOrgBudget: () => secretsOrgBudget,
    services: {
      auditLog: {
        recordPermissionDenied: vi.fn().mockResolvedValue(undefined),
        createAuditLog: vi.fn().mockResolvedValue(undefined)
      },
      telemetry: { sendPostHogEvents: vi.fn().mockResolvedValue(undefined) },
      orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue({}) },
      ...services
    }
  };
  const req = {
    method: "POST",
    actor: { type: "user", id: "user-id", orgId: "org-id", authMethod: null },
    auth: { actor: "user", user: { username: "user@example.com" } },
    auditLogInfo: {}
  };
  const handler = createMcpHandler(() =>
    createMcpServer(server as never, req as never, scopes, {
      mcpAccessService: { assertOrgMcpAccess: vi.fn().mockResolvedValue(undefined) },
      sessionService: { markSessionUsed: vi.fn().mockResolvedValue(undefined) }
    })
  );
  try {
    const response = await handler.fetch(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      })
    );
    // A request without a protocol version is answered as an SSE stream holding the one result.
    const data = (await response.text()).split("\n").find((line) => line.startsWith("data: "));
    return (JSON.parse(data!.slice("data: ".length)) as { result: T }).result;
  } finally {
    await handler.close();
  }
};

describe("MCP tools", () => {
  // Agents choose arguments from these descriptions alone.
  test("every tool parameter has a description", async () => {
    const { tools } = await callMcp<{ tools: { name: string; inputSchema: TJsonSchema }[] }>(
      Object.values(OauthScope),
      "tools/list"
    );
    expect(tools.length).toBeGreaterThan(0);

    const undescribed = tools.flatMap(({ name, inputSchema }) =>
      Object.entries(inputSchema.properties ?? {})
        .filter(([, schema]) => !schema.description)
        .map(([parameter]) => `${name}.${parameter}`)
    );
    expect(undescribed).toEqual([]);
  });

  test("every secrets tool name starts with secrets-management.", async () => {
    const { tools } = await callMcp<{ tools: { name: string }[] }>(
      [OauthScope.SecretsDescribe, OauthScope.SecretsRead, OauthScope.SecretsWrite],
      "tools/list"
    );
    expect(tools.filter(({ name }) => !name.startsWith("secrets-management."))).toEqual([]);
  });

  test("the instructions only name tools the connection lists", async () => {
    const scopes = [OauthScope.SecretsDescribe, OauthScope.SecretsRead, OauthScope.SecretsWrite];
    const { instructions } = await callMcp<{ instructions: string }>(scopes, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" }
    });
    const { tools } = await callMcp<{ tools: { name: string }[] }>(scopes, "tools/list");
    const named = instructions.match(/[a-z]+(?:[.-][a-z]+)+/g) ?? [];
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((name) => !tools.some((tool) => tool.name === name))).toEqual([]);
  });

  // The service needs only describe access to manage a personal secret, which these connections are granted.
  test.each(
    [
      "secrets-management.create-secret",
      "secrets-management.update-secret",
      "secrets-management.delete-secret"
    ].flatMap((tool) => [OauthScope.SecretsDescribe, OauthScope.SecretsRead].map((scope) => [tool, scope]))
  )("%s refuses a personal secret on a %s connection", async (tool, scope) => {
    const result = await callMcp<TToolResult>([scope as OauthScope], "tools/call", {
      name: tool,
      arguments: {
        projectId: "project-id",
        environmentSlug: "dev",
        secretName: "DB_PASSWORD",
        secretValue: "local",
        type: "personal"
      }
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Reconnect and choose Full Access");
  });

  test.each([
    {
      secretPath: "/app",
      recursive: true,
      folders: [
        { id: "a", name: "db", relativePath: "/db" },
        { id: "b", name: "db", relativePath: "/other/db" }
      ],
      paths: ["/app/db", "/app/other/db"]
    },
    { secretPath: "/", recursive: false, folders: [{ id: "c", name: "app" }], paths: ["/app"] }
  ])(
    "secrets-management.list-folders returns each folder's full path (recursive: $recursive)",
    async ({ secretPath, recursive, folders, paths }) => {
      const result = await callMcp<TToolResult>(
        [OauthScope.SecretsDescribe],
        "tools/call",
        {
          name: "secrets-management.list-folders",
          arguments: { projectId: "project-id", environmentSlug: "dev", secretPath, recursive }
        },
        { folder: { getFolders: vi.fn().mockResolvedValue(folders) } }
      );

      const output = JSON.parse(result.content[0].text) as { path: string }[];
      expect(output.map(({ path }) => path)).toEqual(paths);
    }
  );

  // The service returns the user's own personal values unmasked even when values weren't requested.
  test("secrets-management.list-secrets shows no values on a secrets:describe connection, even personal ones", async () => {
    const personalSecret = {
      id: "secret-id",
      secretKey: "DB_PASSWORD",
      type: "personal",
      secretValue: "my-value",
      secretValueHidden: false,
      secretComment: "",
      secretPath: "/",
      version: 1
    };
    const getSecretsRaw = vi.fn().mockResolvedValue({
      secrets: [personalSecret],
      imports: [{ environment: "dev", secretPath: "/shared", secrets: [personalSecret] }]
    });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      {
        name: "secrets-management.list-secrets",
        arguments: { projectId: "project-id", environmentSlug: "dev", includePersonalOverrides: true }
      },
      { secret: { getSecretsRaw } }
    );

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).not.toContain("my-value");
    const output = JSON.parse(result.content[0].text) as {
      secrets: Record<string, unknown>[];
      imports: { secrets: Record<string, unknown>[] }[];
    };
    expect(output.secrets[0]).toMatchObject({ secretKey: "DB_PASSWORD", secretValueHidden: true });
    expect(output.imports[0].secrets[0]).toMatchObject({ secretValueHidden: true });
  });

  const describedSecret = {
    id: "secret-id",
    secretKey: "DB_PASSWORD",
    type: "shared",
    secretValue: "",
    secretValueHidden: true,
    secretComment: "",
    secretPath: "/",
    version: 1
  };

  test("secrets-management.list-secrets checks the organization's read budget inside the read slot and charges every secret returned", async () => {
    const steps: string[] = [];
    const secretsOrgBudget = {
      check: vi.fn(async () => {
        steps.push("check");
      }),
      charge: vi.fn()
    };
    const getSecretsRaw = vi.fn(async ({ secretReadSlot }: { secretReadSlot: TConcurrencySlot }) =>
      secretReadSlot(async () => {
        steps.push("load");
        return {
          secrets: [describedSecret, describedSecret],
          imports: [{ environment: "dev", secretPath: "/shared", secrets: [describedSecret] }]
        };
      })
    );

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      { name: "secrets-management.list-secrets", arguments: { projectId: "project-id", environmentSlug: "dev" } },
      { secret: { getSecretsRaw } },
      { secretsOrgBudget }
    );

    expect(result.isError).toBeUndefined();
    expect(steps).toEqual(["check", "load"]);
    expect(secretsOrgBudget.charge).toHaveBeenCalledWith(3);
  });

  test("secrets-management.list-secrets reports a read the instance has no room for as a retryable tool error", async () => {
    const secretsOrgBudget = { check: vi.fn(), charge: vi.fn() };
    const getSecretsRaw = vi.fn(async ({ secretReadSlot }: { secretReadSlot: TConcurrencySlot }) =>
      secretReadSlot(async () => ({ secrets: [describedSecret], imports: [] }))
    );

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      { name: "secrets-management.list-secrets", arguments: { projectId: "project-id", environmentSlug: "dev" } },
      { secret: { getSecretsRaw } },
      {
        secretsOrgBudget,
        secretReadSlot: async () => {
          throw new ServerBusyError({ message: "This request could not be completed. Please retry" });
        }
      }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("This request could not be completed. Please retry");
    expect(secretsOrgBudget.charge).not.toHaveBeenCalled();
  });

  test("secrets-management.get-secret charges the organization's read budget for the imported secrets its search loads", async () => {
    const secretsOrgBudget = { check: vi.fn(), charge: vi.fn() };
    const getSecretByNameRaw = vi.fn(async ({ secretReadSlot }: { secretReadSlot: TConcurrencySlot }) => {
      await secretReadSlot(async (reportSize) => reportSize(40));
      return describedSecret;
    });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      {
        name: "secrets-management.get-secret",
        arguments: { projectId: "project-id", environmentSlug: "dev", secretName: "DB_PASSWORD" }
      },
      { secret: { getSecretByNameRaw } },
      { secretsOrgBudget }
    );

    expect(result.isError).toBeUndefined();
    expect(secretsOrgBudget.check).toHaveBeenCalledOnce();
    expect(secretsOrgBudget.charge).toHaveBeenCalledWith(40);
  });

  test("secrets-management.update-environment changes the environment its slug names", async () => {
    const updateEnvironment = vi.fn().mockResolvedValue({
      old: { name: "Dev", slug: "dev", position: 1 },
      environment: { id: "env-id", name: "Development", slug: "development", position: 1 }
    });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: "secrets-management.update-environment",
        arguments: {
          projectId: "project-id",
          environmentSlug: "dev",
          name: "Development",
          newEnvironmentSlug: "development"
        }
      },
      { projectEnv: { getEnvironmentBySlug: vi.fn().mockResolvedValue({ id: "env-id" }), updateEnvironment } }
    );

    expect(result.isError).toBeUndefined();
    expect(updateEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({ id: "env-id", name: "Development", slug: "development" })
    );
  });

  // A soft-deleted environment can be restored, so an agent's mistake can be undone.
  test("secrets-management.delete-environment never deletes permanently", async () => {
    const deleteEnvironment = vi.fn().mockResolvedValue({ id: "env-id", name: "Dev", slug: "dev" });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      { name: "secrets-management.delete-environment", arguments: { projectId: "project-id", environmentSlug: "dev" } },
      { projectEnv: { getEnvironmentBySlug: vi.fn().mockResolvedValue({ id: "env-id" }), deleteEnvironment } }
    );

    expect(result.isError).toBeUndefined();
    expect(deleteEnvironment).toHaveBeenCalledWith(expect.objectContaining({ id: "env-id" }));
    expect((deleteEnvironment.mock.calls[0][0] as { hardDelete?: boolean }).hardDelete).toBeFalsy();
  });

  test("secrets-management.create-secret-import imports the source into the folder it names", async () => {
    const createImport = vi.fn().mockResolvedValue({
      id: "import-id",
      folderId: "folder-id",
      importPath: "/shared",
      position: 1,
      isReplication: false,
      importEnv: { slug: "prod", projectId: "project-id" }
    });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: "secrets-management.create-secret-import",
        arguments: {
          projectId: "project-id",
          environmentSlug: "dev",
          secretPath: "/app",
          sourceEnvironmentSlug: "prod",
          sourceSecretPath: "shared//"
        }
      },
      { secretImport: { createImport } }
    );

    expect(createImport).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: "dev",
        path: "/app",
        data: { environment: "prod", path: "/shared", sourceProjectId: undefined }
      })
    );
    expect(JSON.parse(result.content[0].text)).toEqual({
      id: "import-id",
      sourceProjectId: "project-id",
      sourceEnvironmentSlug: "prod",
      sourceSecretPath: "/shared",
      position: 1,
      isReplication: false
    });
  });

  test("secrets-management.list-secret-imports hides the reserved import a replication keeps", async () => {
    const secretImport = (id: string, isReplication: boolean, isReserved: boolean) => ({
      id,
      folderId: "folder-id",
      importPath: "/shared",
      position: 1,
      isReplication,
      isReserved,
      importEnv: { slug: "prod", projectId: "project-id" }
    });
    const getImports = vi
      .fn()
      .mockResolvedValue([secretImport("replication-id", true, false), secretImport("reserved-id", false, true)]);

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      {
        name: "secrets-management.list-secret-imports",
        arguments: { projectId: "project-id", environmentSlug: "dev", secretPath: "/app" }
      },
      { secretImport: { getImports } }
    );

    expect((JSON.parse(result.content[0].text) as { id: string }[]).map(({ id }) => id)).toEqual(["replication-id"]);
  });
});

describe("dynamic secret tools", () => {
  const location = { projectId: "project-id", environmentSlug: "dev", secretPath: "/db" };
  const createdAt = new Date("2026-06-01T00:00:00Z");
  const dynamicSecret = {
    id: "dynamic-secret-id",
    name: "postgres-readonly",
    type: "sql-database",
    defaultTTL: "1h",
    maxTTL: null,
    status: null,
    statusDetails: null,
    encryptedInput: Buffer.from("stored inputs"),
    folderId: "folder-id",
    createdAt,
    updatedAt: createdAt
  };
  const getProject = () => vi.fn().mockResolvedValue({ id: "project-id", slug: "project-slug" });

  test("secrets-management.list-dynamic-secrets returns their settings and status without their stored inputs or the provider's error text, and records the list", async () => {
    const createAuditLog = vi.fn();
    const listDynamicSecretsByEnv = vi.fn().mockResolvedValue({
      dynamicSecrets: [
        {
          ...dynamicSecret,
          usernameTemplate: "{{identity.name}}-{{random 5}}",
          metadata: [{ id: "metadata-id", key: "team", value: "platform" }],
          status: DynamicSecretStatus.FailedDeletion,
          statusDetails: "Failed to revoke lease from provider: password authentication failed"
        }
      ],
      environment: "dev",
      secretPath: "/db",
      projectId: "project-id"
    });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      { name: "secrets-management.list-dynamic-secrets", arguments: location },
      { dynamicSecret: { listDynamicSecretsByEnv }, auditLog: { recordPermissionDenied: vi.fn(), createAuditLog } }
    );

    expect(listDynamicSecretsByEnv).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-id", environmentSlug: "dev", path: "/db" })
    );
    expect(JSON.parse(result.content[0].text)).toEqual([
      {
        id: "dynamic-secret-id",
        name: "postgres-readonly",
        provider: "sql-database",
        defaultTTL: "1h",
        maxTTL: null,
        usernameTemplate: "{{identity.name}}-{{random 5}}",
        metadata: [{ key: "team", value: "platform" }],
        status: DynamicSecretStatus.FailedDeletion,
        createdAt: createdAt.toISOString(),
        updatedAt: createdAt.toISOString()
      }
    ]);
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-id",
        event: {
          type: EventType.LIST_DYNAMIC_SECRETS,
          metadata: { environment: "dev", secretPath: "/db", projectId: "project-id" }
        }
      })
    );
  });

  test("secrets-management.create-dynamic-secret checks the provider's inputs before creating anything", async () => {
    const create = vi.fn();

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: "secrets-management.create-dynamic-secret",
        arguments: {
          ...location,
          dynamicSecretName: "postgres-readonly",
          defaultTTL: "1h",
          provider: { type: "sql-database", inputs: { host: "db.internal" } }
        }
      },
      { projectManagement: { getProject: getProject() }, dynamicSecret: { create } }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("password");
    expect(create).not.toHaveBeenCalled();
  });

  test("secrets-management.create-dynamic-secret refuses a username template with an unknown variable before creating anything", async () => {
    const create = vi.fn();

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: "secrets-management.create-dynamic-secret",
        arguments: {
          ...location,
          dynamicSecretName: "github-totp",
          defaultTTL: "1h",
          provider: { type: "totp", inputs: { configType: "manual", secret: "JBSWY3DP" } },
          usernameTemplate: "{{identity.email}}"
        }
      },
      { projectManagement: { getProject: getProject() }, dynamicSecret: { create } }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("usernameTemplate");
    expect(create).not.toHaveBeenCalled();
  });

  test.each([
    [
      "secrets-management.create-dynamic-secret",
      {
        dynamicSecretName: "github-totp",
        defaultTTL: "1h",
        provider: { type: "totp", inputs: { configType: "manual", secret: "JBSWY3DP" } }
      }
    ],
    ["secrets-management.update-dynamic-secret", { dynamicSecretName: "postgres-readonly" }]
  ])("%s refuses more than 50 metadata entries before writing anything", async (tool, args) => {
    const create = vi.fn();
    const updateByName = vi.fn();

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: tool,
        arguments: {
          ...location,
          ...args,
          metadata: Array.from({ length: 51 }, (_, i) => ({ key: `key-${i}`, value: "value" }))
        }
      },
      { projectManagement: { getProject: getProject() }, dynamicSecret: { create, updateByName } }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("at most 50 metadata entries");
    expect(create).not.toHaveBeenCalled();
    expect(updateByName).not.toHaveBeenCalled();
  });

  // The service checks the metadata against the role, so a role that allows creating only with certain metadata needs it.
  test("secrets-management.create-dynamic-secret creates it in the project the ID names, with its metadata and username template", async () => {
    const create = vi.fn().mockResolvedValue({
      ...dynamicSecret,
      type: "totp",
      projectId: "project-id",
      environment: "dev",
      secretPath: "/db",
      gatewayV2Id: null,
      usernameTemplate: "{{randomUsername}}"
    });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: "secrets-management.create-dynamic-secret",
        arguments: {
          ...location,
          dynamicSecretName: "github-totp",
          defaultTTL: "1h",
          provider: { type: "totp", inputs: { configType: "manual", secret: "JBSWY3DP" } },
          metadata: [{ key: "team", value: "platform" }],
          usernameTemplate: "{{randomUsername}}"
        }
      },
      { projectManagement: { getProject: getProject() }, dynamicSecret: { create } }
    );

    expect(result.isError).toBeUndefined();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        projectSlug: "project-slug",
        environmentSlug: "dev",
        path: "/db",
        name: "github-totp",
        defaultTTL: "1h",
        provider: { type: "totp", inputs: { configType: "manual", secret: "JBSWY3DP" } },
        metadata: [{ key: "team", value: "platform" }],
        usernameTemplate: "{{randomUsername}}"
      })
    );
  });

  test("secrets-management.update-dynamic-secret replaces the metadata and removes the username template when asked", async () => {
    const updateByName = vi.fn().mockResolvedValue({
      dynamicSecret: { ...dynamicSecret, usernameTemplate: null },
      updatedFields: ["metadata", "usernameTemplate"],
      projectId: "project-id",
      environment: "dev",
      secretPath: "/db"
    });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: "secrets-management.update-dynamic-secret",
        arguments: {
          ...location,
          dynamicSecretName: "postgres-readonly",
          metadata: [{ key: "team", value: "data" }],
          usernameTemplate: null
        }
      },
      { projectManagement: { getProject: getProject() }, dynamicSecret: { updateByName } }
    );

    expect(result.isError).toBeUndefined();
    expect(updateByName).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "postgres-readonly",
        metadata: [{ key: "team", value: "data" }],
        usernameTemplate: null
      })
    );
  });

  // Refused before any lookup, so the error can't tell an existing dynamic secret from a missing one.
  test.each(
    [
      [
        "secrets-management.create-dynamic-secret",
        {
          dynamicSecretName: "totp",
          defaultTTL: "1h",
          provider: { type: "totp", inputs: { configType: "manual", secret: "JBSWY3DP" } }
        }
      ],
      ["secrets-management.update-dynamic-secret", { dynamicSecretName: "postgres-readonly" }],
      ["secrets-management.delete-dynamic-secret", { dynamicSecretName: "postgres-readonly" }],
      ["secrets-management.create-dynamic-secret-lease", { dynamicSecretName: "postgres-readonly" }],
      ["secrets-management.list-dynamic-secret-leases", { dynamicSecretName: "postgres-readonly" }],
      ["secrets-management.renew-dynamic-secret-lease", { leaseId: "7c56d1ce-a650-4371-98a3-e87cc6373f9e" }],
      ["secrets-management.revoke-dynamic-secret-lease", { leaseId: "7c56d1ce-a650-4371-98a3-e87cc6373f9e" }]
    ].flatMap(([tool, args]) =>
      [OauthScope.SecretsDescribe, OauthScope.SecretsRead].map((scope) => [tool, scope, args] as const)
    )
  )("%s refuses a %s connection before looking anything up", async (tool, scope, args) => {
    const lookUpProject = getProject();

    const result = await callMcp<TToolResult>(
      [scope],
      "tools/call",
      { name: tool, arguments: { ...location, ...(args as object) } },
      { projectManagement: { getProject: lookUpProject } }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Reconnect and choose Full Access");
    expect(lookUpProject).not.toHaveBeenCalled();
  });

  test("a folder path is looked up and recorded in its canonical form, so an audit search for /db finds it", async () => {
    const createAuditLog = vi.fn();
    const listDynamicSecretsByEnv = vi.fn().mockResolvedValue({ dynamicSecrets: [] });

    await callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      { name: "secrets-management.list-dynamic-secrets", arguments: { ...location, secretPath: "//db/" } },
      { dynamicSecret: { listDynamicSecretsByEnv }, auditLog: { recordPermissionDenied: vi.fn(), createAuditLog } }
    );

    expect(listDynamicSecretsByEnv).toHaveBeenCalledWith(expect.objectContaining({ path: "/db" }));
    const [[auditLog]] = createAuditLog.mock.calls as [[{ event: { metadata: object } }]];
    expect(auditLog.event.metadata).toMatchObject({ secretPath: "/db" });
  });

  test("secrets-management.create-dynamic-secret-lease returns the new credential with the lease, and records the lease", async () => {
    const createAuditLog = vi.fn();
    const expireAt = new Date("2026-06-01T01:00:00Z");
    const create = vi.fn().mockResolvedValue({
      lease: {
        id: "lease-id",
        version: 1,
        externalEntityId: "infisical-user-abc",
        expireAt,
        status: null,
        statusDetails: null,
        dynamicSecretId: "dynamic-secret-id",
        config: null,
        encryptedLeaseData: Buffer.from("lease data"),
        createdAt,
        updatedAt: createdAt
      },
      data: { DB_USERNAME: "infisical-user-abc", DB_PASSWORD: "generated-password" },
      dynamicSecret,
      projectId: "project-id",
      environment: "dev",
      secretPath: "/db"
    });

    const result = await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: "secrets-management.create-dynamic-secret-lease",
        arguments: { ...location, dynamicSecretName: "postgres-readonly", ttl: "30m" }
      },
      {
        projectManagement: { getProject: getProject() },
        dynamicSecretLease: { create },
        auditLog: { recordPermissionDenied: vi.fn(), createAuditLog }
      }
    );

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ projectSlug: "project-slug", name: "postgres-readonly", ttl: "30m" })
    );
    expect(JSON.parse(result.content[0].text)).toEqual({
      lease: {
        id: "lease-id",
        externalEntityId: "infisical-user-abc",
        expireAt: expireAt.toISOString(),
        status: null,
        statusDetails: null,
        createdAt: createdAt.toISOString()
      },
      credentials: { DB_USERNAME: "infisical-user-abc", DB_PASSWORD: "generated-password" }
    });
    const [[auditLog]] = createAuditLog.mock.calls as [[{ event: { type: string; metadata: object } }]];
    expect(auditLog.event.type).toBe(EventType.CREATE_DYNAMIC_SECRET_LEASE);
    expect(auditLog.event.metadata).toMatchObject({ leaseId: "lease-id", dynamicSecretId: "dynamic-secret-id" });
  });

  test("secrets-management.create-dynamic-secret-lease records the project the lease was created in if the slug moved to another project", async () => {
    const createAuditLog = vi.fn();
    const create = vi.fn().mockResolvedValue({
      lease: { id: "lease-id", externalEntityId: "infisical-user-abc", expireAt: createdAt, createdAt },
      data: {},
      dynamicSecret,
      projectId: "other-project-id",
      environment: "dev",
      secretPath: "/db"
    });

    await callMcp<TToolResult>(
      [OauthScope.SecretsWrite],
      "tools/call",
      {
        name: "secrets-management.create-dynamic-secret-lease",
        arguments: { ...location, dynamicSecretName: "postgres-readonly" }
      },
      {
        projectManagement: { getProject: getProject() },
        dynamicSecretLease: { create },
        auditLog: { recordPermissionDenied: vi.fn(), createAuditLog }
      }
    );

    const [[auditLog]] = createAuditLog.mock.calls as [[{ projectId: string; event: { metadata: object } }]];
    expect(auditLog.projectId).toBe("other-project-id");
    expect(auditLog.event.metadata).toMatchObject({ projectId: "other-project-id" });
  });

  test.each(["30", "forever", "11y"])(
    "secrets-management.create-dynamic-secret-lease refuses the TTL %s",
    async (ttl) => {
      const create = vi.fn();

      const result = await callMcp<TToolResult>(
        [OauthScope.SecretsWrite],
        "tools/call",
        {
          name: "secrets-management.create-dynamic-secret-lease",
          arguments: { ...location, dynamicSecretName: "postgres-readonly", ttl }
        },
        { projectManagement: { getProject: getProject() }, dynamicSecretLease: { create } }
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Use a duration from 1m to 10y");
      expect(create).not.toHaveBeenCalled();
    }
  );
});

describe("secrets-management.list-stale-secrets", () => {
  const callListStaleSecrets = (getSummary: ReturnType<typeof vi.fn>, createAuditLog = vi.fn()) =>
    callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      { name: "secrets-management.list-stale-secrets", arguments: { projectId: "project-id" } },
      {
        insights: { getSummary },
        auditLog: { recordPermissionDenied: vi.fn(), createAuditLog }
      }
    );

  test("returns the project's stale secrets and records the insights view", async () => {
    const updatedAt = new Date("2026-06-01T00:00:00Z");
    const getSummary = vi.fn().mockResolvedValue({
      staleSecrets: [{ key: "DB_PASSWORD", environment: "prod", secretPath: "/app", updatedAt }],
      totalStaleCount: 1
    });
    const createAuditLog = vi.fn();

    const result = await callListStaleSecrets(getSummary, createAuditLog);

    expect(getSummary).toHaveBeenCalledWith(
      { projectId: "project-id", staleSecretsOffset: 0, staleSecretsLimit: 50 },
      expect.objectContaining({ id: "user-id" })
    );
    expect(JSON.parse(result.content[0].text)).toEqual({
      staleSecrets: [
        {
          secretKey: "DB_PASSWORD",
          environmentSlug: "prod",
          secretPath: "/app",
          lastChangedAt: updatedAt.toISOString()
        }
      ],
      totalStaleCount: 1
    });
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-id",
        event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_SUMMARY, metadata: { projectId: "project-id" } }
      })
    );
  });

  test("tells the user when the organization's plan doesn't include insights", async () => {
    const planMessage = "Failed to access insights due to plan restriction. Upgrade your plan to access insights.";
    const getSummary = vi.fn().mockRejectedValue(new BadRequestError({ message: planMessage }));

    const result = await callListStaleSecrets(getSummary);

    expect(result).toEqual({ content: [{ type: "text", text: planMessage }], isError: true });
  });
});

describe("secrets-management.list-audit-logs", () => {
  const callListAuditLogs = (
    args: Record<string, unknown>,
    {
      projectType = ProjectType.SecretManager,
      listAuditLogs = vi.fn().mockResolvedValue([]),
      createAuditLog = vi.fn()
    }: {
      projectType?: ProjectType;
      listAuditLogs?: ReturnType<typeof vi.fn>;
      createAuditLog?: ReturnType<typeof vi.fn>;
    }
  ) =>
    callMcp<TToolResult>(
      [OauthScope.SecretsDescribe],
      "tools/call",
      { name: "secrets-management.list-audit-logs", arguments: { projectId: "project-id", ...args } },
      {
        projectManagement: { getProject: vi.fn().mockResolvedValue({ id: "project-id", type: projectType }) },
        auditLog: { recordPermissionDenied: vi.fn(), createAuditLog },
        auditLogQuery: { listAuditLogs }
      }
    );

  test("lists the project's audit logs with the filters given and records the view", async () => {
    const createdAt = new Date("2026-06-01T00:00:00Z");
    const listAuditLogs = vi.fn().mockResolvedValue([
      {
        id: "log-id",
        createdAt,
        event: { type: EventType.UPDATE_SECRET, class: "management", metadata: { secretKey: "DB_PASSWORD" } },
        actor: { type: "user", metadata: { email: "user@example.com" } },
        ipAddress: "127.0.0.1",
        userAgent: "agent",
        userAgentType: "mcp",
        projectName: "Project"
      }
    ]);
    const createAuditLog = vi.fn();

    const result = await callListAuditLogs(
      {
        environmentSlug: "prod",
        secretPath: "app/",
        secretKey: "DB_PASSWORD",
        eventTypes: [EventType.UPDATE_SECRET],
        startDate: "2026-05-01T00:00:00Z",
        endDate: "2026-06-02T00:00:00Z"
      },
      { listAuditLogs, createAuditLog }
    );

    expect((listAuditLogs.mock.calls[0][0] as { filter: unknown }).filter).toEqual({
      projectId: "project-id",
      environment: "prod",
      secretPath: "/app",
      secretKey: "DB_PASSWORD",
      eventType: [EventType.UPDATE_SECRET],
      startDate: "2026-05-01T00:00:00Z",
      endDate: "2026-06-02T00:00:00Z",
      offset: 0,
      limit: 20
    });
    expect(JSON.parse(result.content[0].text)).toEqual({
      startDate: "2026-05-01T00:00:00Z",
      endDate: "2026-06-02T00:00:00Z",
      auditLogs: [
        {
          id: "log-id",
          createdAt: createdAt.toISOString(),
          event: { type: EventType.UPDATE_SECRET, metadata: { secretKey: "DB_PASSWORD" } },
          actor: { type: "user", metadata: { email: "user@example.com" } },
          ipAddress: "127.0.0.1",
          userAgent: "agent",
          userAgentType: "mcp"
        }
      ]
    });
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-id", event: { type: EventType.VIEW_AUDIT_LOGS, metadata: {} } })
    );
  });

  // The view each call records is newer than the end date, so a page read with it can't be shifted by that view.
  test("returns the end date it read up to, for the next pages to reuse", async () => {
    const listAuditLogs = vi.fn().mockResolvedValue([]);

    const result = await callListAuditLogs({}, { listAuditLogs });

    const { endDate } = JSON.parse(result.content[0].text) as { endDate: string };
    expect(endDate).toBe((listAuditLogs.mock.calls[0][0] as { filter: { endDate: string } }).filter.endDate);
  });

  test("records the view for a page after the first too", async () => {
    const createAuditLog = vi.fn();

    await callListAuditLogs({ offset: 1 }, { createAuditLog });

    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-id", event: { type: EventType.VIEW_AUDIT_LOGS, metadata: {} } })
    );
  });

  test.each([ProjectType.PAM, ProjectType.KMS])("refuses a %s project", async (projectType) => {
    const listAuditLogs = vi.fn();

    const result = await callListAuditLogs({}, { projectType, listAuditLogs });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("only reads the audit logs of Secrets Management projects");
    expect(listAuditLogs).not.toHaveBeenCalled();
  });

  test("refuses an event type that doesn't exist", async () => {
    const listAuditLogs = vi.fn();

    const result = await callListAuditLogs({ eventTypes: ["not-an-event"] }, { listAuditLogs });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not-an-event is not an audit log event type");
    expect(listAuditLogs).not.toHaveBeenCalled();
  });

  test.each([
    { dates: { startDate: "2020-01-01T00:00:00Z" }, error: "Dates must be within 3 months" },
    { dates: { endDate: "2020-01-01T00:00:00Z" }, error: "End date cannot be before start date" }
  ])("checks the range with the default for the date not given ($dates)", async ({ dates, error }) => {
    const listAuditLogs = vi.fn();

    const result = await callListAuditLogs(dates, { listAuditLogs });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(error);
    expect(listAuditLogs).not.toHaveBeenCalled();
  });

  test("refuses location filters with event types they don't apply to", async () => {
    const listAuditLogs = vi.fn();

    const result = await callListAuditLogs(
      { environmentSlug: "prod", eventTypes: [EventType.CREATE_DYNAMIC_SECRET_LEASE] },
      { listAuditLogs }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("only filter these secret events");
    expect(listAuditLogs).not.toHaveBeenCalled();
  });
});

describe("insight tools", () => {
  const project = { projectId: "project-id" };
  const actorId = "7c1d8a2e-3f4b-4c5d-8e6f-9a0b1c2d3e4f";

  test.each([
    {
      name: "secrets-management.list-rotations-and-reminders",
      args: project,
      service: "insights.getSummary",
      resolved: { upcomingRotations: [], failedRotations: [], upcomingReminders: [], overdueReminders: [] },
      calledWith: project,
      event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_SUMMARY, metadata: project }
    },
    {
      name: "secrets-management.get-secrets-calendar",
      args: { ...project, month: 12, year: 2026 },
      service: "insights.getCalendar",
      resolved: { rotations: [], reminders: [] },
      calledWith: { ...project, month: 12, year: 2026 },
      event: {
        type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_CALENDAR,
        metadata: { ...project, month: 12, year: 2026 }
      }
    },
    {
      name: "secrets-management.get-secret-access-volume",
      args: project,
      service: "insights.getAccessVolume",
      resolved: { days: [] },
      calledWith: project,
      event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_ACCESS_VOLUME, metadata: project }
    },
    {
      name: "secrets-management.get-auth-method-usage",
      args: project,
      service: "insights.getAuthMethodDistribution",
      resolved: { methods: [] },
      calledWith: { ...project, days: 30 },
      event: { type: EventType.VIEW_INSIGHTS_AUTH_METHODS, metadata: { ...project, days: 30 } }
    },
    {
      name: "secrets-management.list-duplicate-secrets",
      args: project,
      service: "insights.getSecretsDuplication",
      resolved: { result: { secretBlindIndexEnabled: true, groups: [] }, remainingTTL: 10 },
      returned: { secretBlindIndexEnabled: true, groups: [] },
      calledWith: project,
      event: { type: EventType.VIEW_INSIGHTS_SECRETS_DUPLICATION, metadata: project }
    },
    {
      name: "secrets-management.list-unused-access",
      args: project,
      service: "secretReadActivity.listUnusedAccess",
      resolved: { result: { totalCount: 0, actors: [] }, remainingTTL: 10 },
      returned: { totalCount: 0, actors: [] },
      calledWith: { ...project, offset: 0, limit: 20, search: undefined },
      event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_UNUSED_ACCESS, metadata: project }
    },
    {
      name: "secrets-management.list-unused-access-secrets",
      args: { ...project, actorType: "identity", actorId },
      service: "secretReadActivity.getUnusedAccessActor",
      resolved: { result: { actor: { name: "ci" }, secrets: [] }, remainingTTL: 10 },
      returned: { actor: { name: "ci" }, secrets: [] },
      calledWith: { ...project, actorType: "identity", actorId },
      event: {
        type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_UNUSED_ACCESS,
        metadata: { ...project, principalType: "identity", principalId: actorId, principalName: "ci" }
      }
    },
    {
      name: "secrets-management.get-secret-read-activity",
      args: { ...project, environmentSlug: "prod", secretName: "DB_PASSWORD" },
      service: "secretReadActivity.getSecretReadActivity",
      resolved: { actors: [] },
      calledWith: { ...project, environment: "prod", secretPath: "/", secretName: "DB_PASSWORD" }
    },
    {
      name: "secrets-management.get-project-counts",
      args: project,
      service: "insights.getCounts",
      resolved: { secretCount: 3 },
      calledWith: project,
      event: { type: EventType.VIEW_INSIGHTS_SECRETS_MANAGEMENT_COUNTS, metadata: project }
    }
  ])(
    "$name returns the insight and records the view its REST route records",
    async ({ name, args, service, resolved, returned, calledWith, event }) => {
      const [serviceName, method] = service.split(".");
      const run = vi.fn().mockResolvedValue(resolved);
      const createAuditLog = vi.fn();

      const result = await callMcp<TToolResult>(
        [OauthScope.SecretsDescribe],
        "tools/call",
        { name, arguments: args },
        { [serviceName]: { [method]: run }, auditLog: { recordPermissionDenied: vi.fn(), createAuditLog } }
      );

      expect(run).toHaveBeenCalledWith(calledWith, expect.objectContaining({ id: "user-id" }));
      expect(JSON.parse(result.content[0].text)).toEqual(returned ?? resolved);
      if (event) {
        expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-id", event }));
      } else {
        expect(createAuditLog).not.toHaveBeenCalled();
      }
    }
  );
});
