import { createMcpHandler } from "@modelcontextprotocol/server";
import * as x509 from "@peculiar/x509";

import { ProjectType } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { EventType, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { DynamicSecretStatus } from "@app/ee/services/dynamic-secret/dynamic-secret-types";
import { OauthScope } from "@app/lib/auth/oauth-scopes";
import { TConcurrencySlot } from "@app/lib/concurrency/concurrency-limiter";
import { BadRequestError, ForbiddenRequestError, NotFoundError, ServerBusyError } from "@app/lib/errors";
import { OrderByDirection } from "@app/lib/types";
import { CaStatus, CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { CertificateChangeVia, getRequestVia } from "@app/services/certificate-common/certificate-change-attribution";
import { certificateNotFoundError } from "@app/services/certificate-common/certificate-errors";
import { CertificateRequestStatus } from "@app/services/certificate-request/certificate-request-types";
import {
  CertificateDeletionStatus,
  CertificateRevocationStatus,
  CertKeyAlgorithm,
  CertStatus,
  CrlReason
} from "@app/services/certificate/certificate-types";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import { PkiSyncExportFormat } from "@app/services/pki-sync/pki-sync-export-fns";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { createMcpServer } from "./mcp-server";

const TEST_PRIVATE_KEY_PEM = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");

vi.mock("@app/lib/request-context/oauth-delegation", () => ({ isScopeNarrowedRequest: () => true }));
vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SITE_URL: "https://app.example.com" })
}));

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
    actor: {
      type: "user",
      id: "user-id",
      orgId: "org-id",
      authMethod: null,
      audit: { origin: () => ({ userAgentType: UserAgentType.WEB }) }
    },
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

  // Clients prefix a tool's name with the server's (mcp__infisical__) and refuse names longer than 64 characters.
  test("every Certificate Manager tool name starts with certificate-manager. and fits in 48 characters", async () => {
    const { tools } = await callMcp<{ tools: { name: string }[] }>(
      [OauthScope.CertificateManagerRead, OauthScope.CertificateManagerWrite],
      "tools/list"
    );
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter(({ name }) => !name.startsWith("certificate-manager.") || name.length > 48)).toEqual([]);
  });

  test("the instructions only name tools the connection lists", async () => {
    const scopes = Object.values(OauthScope);
    const { instructions } = await callMcp<{ instructions: string }>(scopes, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" }
    });
    const { tools } = await callMcp<{ tools: { name: string }[] }>(scopes, "tools/list");
    const named = instructions.replace(/[a-z-]+:[a-z]+/g, "").match(/[a-z]+(?:[.-][a-z]+)+/g) ?? [];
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

describe("secrets-management.list-secret-versions", () => {
  const secretId = "7d1f7a0e-3f0c-4c55-9d0e-0a4b8f1f7c11";
  const buildVersion = (version: number) => ({
    id: `version-${version}`,
    projectId: "project-id",
    environment: "prod",
    secretPath: "/app",
    secretKey: "OLD_DB_PASSWORD",
    type: "shared",
    secretValue: `value-${version}`,
    secretValueHidden: false,
    secretComment: "",
    version,
    isRedacted: false,
    createdAt: new Date("2026-12-01T00:00:00.000Z")
  });

  const listVersions = async (scopes: OauthScope[], versions = [buildVersion(2), buildVersion(1)]) => {
    const createAuditLog = vi.fn().mockResolvedValue(undefined);
    const recordRead = vi.fn().mockResolvedValue(undefined);
    const result = await callMcp<TToolResult>(
      scopes,
      "tools/call",
      { name: "secrets-management.list-secret-versions", arguments: { secretId } },
      {
        secret: {
          getSecretByIdRaw: vi.fn().mockResolvedValue({ ...buildVersion(2), secretKey: "DB_PASSWORD" }),
          getSecretVersions: vi.fn().mockResolvedValue(versions)
        },
        secretReadActivity: { recordRead },
        auditLog: { createAuditLog, recordPermissionDenied: vi.fn().mockResolvedValue(undefined) }
      }
    );
    return { result, createAuditLog, recordRead };
  };

  test("records the secret under its current name and which versions were returned", async () => {
    const { result, createAuditLog } = await listVersions([OauthScope.SecretsRead]);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject([
      { versionId: "version-2", version: 2, secretValue: "value-2" },
      { versionId: "version-1", version: 1, secretValue: "value-1" }
    ]);
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-id",
        event: {
          type: EventType.LIST_SECRET_VERSIONS,
          metadata: {
            environment: "prod",
            secretPath: "/app",
            secretId,
            secretKey: "DB_PASSWORD",
            secretVersions: [2, 1]
          }
        }
      })
    );
  });

  test("counts as a read of the secret when a value was returned", async () => {
    const { recordRead } = await listVersions([OauthScope.SecretsRead]);

    expect(recordRead).toHaveBeenCalledWith({
      actor: "user",
      actorId: "user-id",
      projectId: "project-id",
      secretIds: [secretId],
      referencesExpanded: false
    });
  });

  test.each([
    ["hidden", { secretValueHidden: true }],
    ["redacted", { isRedacted: true }]
  ])("doesn't count as a read when every value is %s", async (_, override) => {
    const { result, recordRead } = await listVersions([OauthScope.SecretsRead], [{ ...buildVersion(1), ...override }]);

    expect(result.isError).toBeUndefined();
    expect(recordRead).not.toHaveBeenCalled();
  });

  test("shows no values on a secrets:describe connection", async () => {
    const { result, recordRead } = await listVersions([OauthScope.SecretsDescribe]);

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).not.toContain("value-2");
    expect(JSON.parse(result.content[0].text)).toMatchObject([
      { secretValueHidden: true },
      { secretValueHidden: true }
    ]);
    expect(recordRead).not.toHaveBeenCalled();
  });

  test("returns an empty list past the last version", async () => {
    const { result, createAuditLog } = await listVersions([OauthScope.SecretsRead], []);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual([]);
    expect(createAuditLog).not.toHaveBeenCalled();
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

describe("certificate tools", () => {
  const projectId = "cert-manager-project-id";
  const certManagerProjectResolver = {
    resolve: vi.fn().mockResolvedValue(projectId),
    getActiveProjectId: vi.fn().mockResolvedValue(projectId)
  };
  const callTool = (
    name: string,
    args: Record<string, unknown>,
    services: Record<string, unknown>,
    scopes = [OauthScope.CertificateManagerRead, OauthScope.CertificateManagerWrite]
  ) =>
    callMcp<TToolResult>(scopes, "tools/call", { name, arguments: args }, { certManagerProjectResolver, ...services });
  const output = (result: TToolResult) => JSON.parse(result.content[0].text) as Record<string, unknown>;
  const sendPostHogEvents = vi.fn().mockResolvedValue(undefined);
  const telemetry = { sendPostHogEvents };
  const createAuditLog = vi.fn().mockResolvedValue(undefined);
  const auditLog = { recordPermissionDenied: vi.fn(), createAuditLog };
  const loggedEventTypes = () => createAuditLog.mock.calls.map(([{ event }]) => (event as { type: EventType }).type);
  const sentEvents = () => sendPostHogEvents.mock.calls.map(([{ event }]) => event as PostHogEventTypes);

  beforeEach(() => {
    sendPostHogEvents.mockClear();
    createAuditLog.mockClear();
  });

  test("a refused Certificate Manager tool records the denial in the organization's Certificate Manager", async () => {
    const recordPermissionDenied = vi.fn().mockResolvedValue(undefined);

    const result = await callTool(
      "certificate-manager.get-certificate",
      { certificateId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11" },
      {
        certificate: {
          getCert: vi.fn().mockRejectedValue(new ForbiddenRequestError({ message: "Not allowed" }))
        },
        auditLog: { recordPermissionDenied, createAuditLog },
        telemetry
      }
    );
    await new Promise(setImmediate);

    expect(result.isError).toBe(true);
    expect(recordPermissionDenied).toHaveBeenCalledWith(expect.objectContaining({ projectId }));
  });

  test("a connection with only Secrets Management scopes lists no Certificate Manager tool", async () => {
    const { tools } = await callMcp<{ tools: { name: string }[] }>([OauthScope.SecretsWrite], "tools/list");

    expect(tools.map(({ name }) => name)).not.toContain("certificate-manager.search-certificates");
    expect(tools.map(({ name }) => name)).not.toContain("certificate-manager.request-certificate");
  });

  test("a Read Only connection still lists the tools it will refuse at call time", async () => {
    const { tools } = await callMcp<{ tools: { name: string }[] }>([OauthScope.CertificateManagerRead], "tools/list");

    expect(tools).toHaveLength(26);
    expect(tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "certificate-manager.search-certificates",
        "certificate-manager.get-private-key",
        "certificate-manager.request-certificate",
        "certificate-manager.delete-authority"
      ])
    );
  });

  test("the tools whose certificates a sync can deliver are marked destructive", async () => {
    const { tools } = await callMcp<{ tools: { name: string; annotations?: { destructiveHint?: boolean } }[] }>(
      [OauthScope.CertificateManagerRead],
      "tools/list"
    );

    const destructiveToolNames = tools
      .filter(({ annotations }) => annotations?.destructiveHint)
      .map(({ name }) => name);
    expect(destructiveToolNames).toEqual(
      expect.arrayContaining([
        "certificate-manager.request-certificate",
        "certificate-manager.renew-certificate",
        "certificate-manager.create-sync"
      ])
    );
  });

  test.each([
    [
      "certificate-manager.request-certificate",
      {
        profileId: "2a181760-3638-4330-9bb9-a07c507a3be2",
        applicationId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d",
        commonName: "a.example.com"
      }
    ],
    [
      "certificate-manager.update-application",
      { applicationId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d", profileIds: [] }
    ],
    [
      "certificate-manager.request-certificate",
      {
        profileId: "2a181760-3638-4330-9bb9-a07c507a3be2",
        applicationId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d",
        attributes: { altNames: [{ type: "dns_name", value: "a.example.com", extra: true }] }
      }
    ],
    ["certificate-manager.create-policy", { name: "web", validity: { max: "30d", extra: true } }],
    ["certificate-manager.list-authorities", { "": "x" }],
    ["certificate-manager.list-authorities", { constructor: "x" }],
    [
      "certificate-manager.create-profile",
      {
        name: "web",
        certificatePolicyId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d",
        issuerType: "ca",
        caId: "2a181760-3638-4330-9bb9-a07c507a3be2",
        externalConfigs: { template: "WebServer", extra: true }
      }
    ]
  ])("%s refuses a field it does not take instead of ignoring it", async (tool, args) => {
    const result = await callTool(tool, args, {}, [
      OauthScope.CertificateManagerRead,
      OauthScope.CertificateManagerWrite
    ]);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Unrecognized field");
  });

  test("certificate-manager.create-profile takes the profile's name and returns it as name", async () => {
    const createProfile = vi.fn().mockResolvedValue({
      id: "profile-id",
      slug: "web",
      description: null,
      projectId,
      enrollmentType: null,
      issuerType: "self-signed",
      caId: null,
      certificatePolicyId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d"
    });

    const result = await callTool(
      "certificate-manager.create-profile",
      { name: "web", certificatePolicyId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d", issuerType: "self-signed" },
      { certificateProfile: { createProfile }, auditLog, telemetry },
      [OauthScope.CertificateManagerRead, OauthScope.CertificateManagerWrite]
    );

    expect((createProfile.mock.calls[0][0] as { data: { slug: string } }).data.slug).toBe("web");
    expect(output(result)).toMatchObject({ id: "profile-id", name: "web" });
    expect(output(result)).not.toHaveProperty("slug");
  });

  test("certificate-manager.create-profile names the name field when the name has invalid characters", async () => {
    const createProfile = vi.fn();

    const result = await callTool(
      "certificate-manager.create-profile",
      { name: "Web Servers", certificatePolicyId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d", issuerType: "self-signed" },
      { certificateProfile: { createProfile }, auditLog, telemetry }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Name must contain only lowercase letters, numbers, and hyphens");
    expect(createProfile).not.toHaveBeenCalled();
  });

  test.each([
    [
      "certificate-manager.list-profiles",
      {},
      {
        listProfiles: vi.fn().mockResolvedValue({
          profiles: [
            {
              id: "profile-id",
              slug: "web",
              description: null,
              issuerType: "ca",
              caId: null,
              certificatePolicyId: null
            }
          ],
          totalCount: 1
        })
      },
      (result: Record<string, unknown>) => (result.profiles as Record<string, unknown>[])[0]
    ],
    [
      "certificate-manager.delete-profile",
      { certificateProfileId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d" },
      { deleteProfile: vi.fn().mockResolvedValue({ id: "profile-id", slug: "web", projectId }) },
      (result: Record<string, unknown>) => result
    ]
  ])("%s returns the profile's name as name", async (tool, args, certificateProfile, pickProfile) => {
    const result = await callTool(tool, args, { certificateProfile, auditLog, telemetry });

    const profile = pickProfile(output(result));
    expect(profile).toMatchObject({ id: "profile-id", name: "web" });
    expect(profile).not.toHaveProperty("slug");
  });

  test("certificate-manager.create-profile refuses null settings for an external certificate authority", async () => {
    const result = await callTool(
      "certificate-manager.create-profile",
      {
        name: "web",
        certificatePolicyId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d",
        issuerType: "ca",
        caId: "2a181760-3638-4330-9bb9-a07c507a3be2",
        externalConfigs: null
      },
      {},
      [OauthScope.CertificateManagerRead, OauthScope.CertificateManagerWrite]
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("externalConfigs");
  });

  test("certificate-manager.update-application names every field it does not take", async () => {
    const result = await callTool(
      "certificate-manager.update-application",
      { applicationId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d", descrption: "x", displayName: "y" },
      {},
      [OauthScope.CertificateManagerRead, OauthScope.CertificateManagerWrite]
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Unrecognized field "descrption"');
    expect(result.content[0].text).toContain('Unrecognized field "displayName"');
  });

  test("certificate-manager.search-certificates with expiresWithinDays looks only at active certificates expiring from now to the end of the window", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-01T00:00:00Z"), toFake: ["Date"] });
    const searchCertificatesWithCurrentStatus = vi.fn().mockResolvedValue({ certificates: [], totalCount: 0 });

    try {
      await callTool(
        "certificate-manager.search-certificates",
        { expiresWithinDays: 30 },
        { project: { searchCertificatesWithCurrentStatus } },
        [OauthScope.CertificateManagerRead]
      );
    } finally {
      vi.useRealTimers();
    }

    expect(searchCertificatesWithCurrentStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: [CertStatus.ACTIVE],
        notAfterFrom: new Date("2026-12-01T00:00:00Z"),
        notAfterTo: new Date("2026-12-31T00:00:00Z"),
        sortBy: "notAfter",
        sortOrder: OrderByDirection.ASC
      })
    );
  });

  describe("certificate-manager.get-certificate", () => {
    const certificateId = "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11";
    const getCertificate = (getCert: ReturnType<typeof vi.fn>) =>
      callTool(
        "certificate-manager.get-certificate",
        { certificateId },
        {
          certificate: {
            getCert,
            getCertBody: vi.fn().mockResolvedValue({
              certificate: "-----BEGIN CERTIFICATE-----",
              certificateChain: "-----BEGIN CHAIN-----"
            })
          },
          auditLog
        },
        [OauthScope.CertificateManagerRead]
      );

    test("reports a certificate past its notAfter as expired, as certificate-manager.search-certificates does", async () => {
      const getCert = vi.fn().mockResolvedValue({
        cert: { id: certificateId, projectId, status: CertStatus.ACTIVE, notAfter: new Date("2020-01-01T00:00:00Z") }
      });

      const result = await getCertificate(getCert);

      expect(output(result).status).toBe(CertStatus.EXPIRED);
    });

    test("returns a deleted certificate that certificate-manager.search-certificates lists, without a PEM body", async () => {
      const getCert = vi.fn().mockResolvedValue({
        cert: {
          id: certificateId,
          projectId,
          status: CertStatus.ACTIVE,
          notAfter: new Date("2099-01-01T00:00:00Z"),
          deletedAt: new Date("2026-01-01T00:00:00Z")
        }
      });

      const result = await getCertificate(getCert);

      expect(getCert).toHaveBeenCalledWith(expect.objectContaining({ id: certificateId, includeDeleted: true }));
      expect(output(result).status).toBe(CertStatus.DELETED);
      expect(output(result)).not.toHaveProperty("certificate");
    });

    test("returns the certificate and its chain without a private key", async () => {
      const getCert = vi.fn().mockResolvedValue({
        cert: {
          id: certificateId,
          projectId,
          status: CertStatus.ACTIVE,
          notAfter: new Date("2099-01-01T00:00:00Z"),
          privateKey: TEST_PRIVATE_KEY_PEM
        }
      });

      const result = await getCertificate(getCert);

      expect(output(result).certificate).toBe("-----BEGIN CERTIFICATE-----");
      expect(output(result).certificateChain).toBe("-----BEGIN CHAIN-----");
      expect(output(result)).not.toHaveProperty("privateKey");
      expect(result.content[0].text).not.toContain("PRIVATE KEY");
    });

    test("points to certificate-manager.search-certificates when the certificate doesn't exist", async () => {
      const getCert = vi.fn().mockRejectedValue(certificateNotFoundError({ id: certificateId }));

      const result = await getCertificate(getCert);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("certificate-manager.search-certificates");
      expect(result.content[0].text).not.toContain("/api/");
    });
  });

  describe("certificate-manager.request-certificate", () => {
    const auditEvent = { type: EventType.ISSUE_CERTIFICATE_FROM_PROFILE, metadata: {} };
    const request = (requestCertificate: ReturnType<typeof vi.fn>) =>
      callTool(
        "certificate-manager.request-certificate",
        {
          profileId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11",
          applicationId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d",
          attributes: { commonName: "app.example.com" }
        },
        { certificateV3: { requestCertificate }, auditLog, telemetry }
      );

    test("refuses a request without an application before issuing", async () => {
      const requestCertificate = vi.fn();

      const result = await callTool(
        "certificate-manager.request-certificate",
        { profileId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11", attributes: { commonName: "app.example.com" } },
        { certificateV3: { requestCertificate }, auditLog, telemetry }
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("applicationId");
      expect(requestCertificate).not.toHaveBeenCalled();
    });

    test("issues from the profile inside the application it names", async () => {
      const requestCertificate = vi.fn().mockResolvedValue({
        status: CertificateRequestStatus.PENDING_APPROVAL,
        certificateRequestId: "request-id",
        projectId,
        profileName: "web",
        auditEvent
      });

      await request(requestCertificate);

      expect(requestCertificate).toHaveBeenCalledWith(
        expect.objectContaining({
          profileId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11",
          applicationId: "fb4276a8-07e9-4221-91bc-322faf5c4b7d"
        })
      );
    });

    test("returns the request ID and status, with no certificate, while it waits for approval", async () => {
      const requestCertificate = vi.fn().mockResolvedValue({
        status: CertificateRequestStatus.PENDING_APPROVAL,
        certificateRequestId: "request-id",
        projectId,
        profileName: "web",
        auditEvent
      });

      const result = await request(requestCertificate);

      expect(output(result)).toMatchObject({
        status: CertificateRequestStatus.PENDING_APPROVAL,
        certificateRequestId: "request-id"
      });
      expect(output(result).certificate).toBeUndefined();
      expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ projectId, event: auditEvent }));
    });

    test("returns the issued certificate without the private key the service holds", async () => {
      const requestCertificate = vi.fn().mockResolvedValue({
        status: CertificateRequestStatus.ISSUED,
        certificateRequestId: "request-id",
        projectId,
        profileName: "web",
        certificate: "-----BEGIN CERTIFICATE-----",
        privateKey: TEST_PRIVATE_KEY_PEM,
        auditEvent
      });

      const result = await request(requestCertificate);

      expect(output(result).certificate).toBe("-----BEGIN CERTIFICATE-----");
      expect(result.content[0].text).not.toContain("PRIVATE KEY");
    });
  });

  describe("certificate-manager.renew-certificate", () => {
    const renew = (status: CertificateRequestStatus) =>
      callTool(
        "certificate-manager.renew-certificate",
        { certificateId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11" },
        {
          certificateV3: {
            renewCertificate: vi.fn().mockResolvedValue({
              status,
              certificateRequestId: "request-id",
              projectId,
              profileName: "web",
              privateKey: TEST_PRIVATE_KEY_PEM,
              ...(status === CertificateRequestStatus.PENDING_APPROVAL && {
                certificateId: "",
                serialNumber: "",
                certificate: "",
                certificateChain: "",
                issuingCaCertificate: ""
              })
            })
          },
          auditLog,
          telemetry
        }
      );

    test("returns the request ID without counting a renewal while the renewal waits for approval", async () => {
      const result = await renew(CertificateRequestStatus.PENDING_APPROVAL);

      expect(output(result)).toEqual({
        status: CertificateRequestStatus.PENDING_APPROVAL,
        certificateRequestId: "request-id"
      });
      expect(sentEvents()).not.toContain(PostHogEventTypes.CertificateRenewed);
    });

    test("never returns the private key of a renewed certificate and counts the renewal", async () => {
      const result = await renew(CertificateRequestStatus.ISSUED);

      expect(result.content[0].text).not.toContain("PRIVATE KEY");
      expect(sentEvents()).toContain(PostHogEventTypes.CertificateRenewed);
    });
  });

  describe("certificate-manager.revoke-certificate", () => {
    const cert = { id: "cert-id", commonName: "app.example.com", serialNumber: "01", applicationId: null };
    const revoke = (revokeResult: Record<string, unknown>) =>
      callTool(
        "certificate-manager.revoke-certificate",
        { certificateId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11", revocationReason: CrlReason.KEY_COMPROMISE },
        {
          certificate: {
            revokeCert: vi.fn().mockResolvedValue({ cert, ca: { projectId }, applicationName: null, ...revokeResult })
          },
          auditLog,
          telemetry
        }
      );

    test("opens an approval request and leaves the certificate valid when its application requires approval", async () => {
      const result = await revoke({
        status: CertificateRevocationStatus.PendingApproval,
        approvalRequestId: "approval-id"
      });

      expect(output(result)).toMatchObject({
        status: CertificateRevocationStatus.PendingApproval,
        approvalRequestId: "approval-id",
        nextStep:
          "The request waits for approval in Certificate Manager: https://app.example.com/organizations/org-id/cert-manager/approvals/approval-id?policyType=cert-revocation&from=root-requests"
      });
      expect(loggedEventTypes()).toContain(EventType.REQUEST_CERT_REVOCATION);
      expect(sentEvents()).not.toContain(PostHogEventTypes.CertificateRevoked);
    });

    test("attributes the revocation to MCP rather than the session's client", async () => {
      const revokeCert = vi.fn().mockResolvedValue({
        cert,
        ca: { projectId },
        applicationName: null,
        status: CertificateRevocationStatus.Revoked,
        revokedAt: new Date()
      });

      await callTool(
        "certificate-manager.revoke-certificate",
        { certificateId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11", revocationReason: CrlReason.KEY_COMPROMISE },
        { certificate: { revokeCert }, auditLog, telemetry }
      );

      const [{ actor }] = revokeCert.mock.calls[0] as [{ actor: TActorContext }];
      expect(getRequestVia(actor)).toBe(CertificateChangeVia.Mcp);
    });

    test("records the revocation when no approval is required", async () => {
      const result = await revoke({ status: CertificateRevocationStatus.Revoked, revokedAt: new Date() });

      expect(output(result).status).toBe(CertificateRevocationStatus.Revoked);
      expect(loggedEventTypes()).toContain(EventType.REVOKE_CERT);
      expect(sentEvents()).toContain(PostHogEventTypes.CertificateRevoked);
    });
  });

  describe("certificate-manager.get-private-key", () => {
    const certificateId = "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11";

    test("returns the private key with the certificate ID and records the download", async () => {
      const getCertPrivateKey = vi.fn().mockResolvedValue({
        cert: { id: certificateId, projectId, commonName: "app.example.com", serialNumber: "01", applicationId: null },
        applicationName: null,
        certPrivateKey: TEST_PRIVATE_KEY_PEM
      });

      const result = await callTool(
        "certificate-manager.get-private-key",
        { certificateId },
        { certificate: { getCertPrivateKey }, auditLog, telemetry }
      );

      expect(output(result)).toEqual({ certificateId, privateKey: TEST_PRIVATE_KEY_PEM });
      expect(loggedEventTypes()).toContain(EventType.GET_CERT_PRIVATE_KEY);
      expect(sentEvents()).toContain(PostHogEventTypes.CertificatePrivateKeyDownloaded);
    });

    test("is refused on a Read Only connection, with the denial recorded and no key returned", async () => {
      const recordPermissionDenied = vi.fn();
      const getCertPrivateKey = vi.fn().mockRejectedValue(
        new PermissionDeniedError({
          denial: { action: "read-private-key", subject: "certificates", matchedRules: [] } as never
        })
      );

      const result = await callTool(
        "certificate-manager.get-private-key",
        { certificateId },
        { certificate: { getCertPrivateKey }, auditLog: { recordPermissionDenied, createAuditLog }, telemetry },
        [OauthScope.CertificateManagerRead]
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("You are not allowed to read-private-key on certificates");
      const [[denied]] = recordPermissionDenied.mock.calls as [[{ metadata: Record<string, unknown> }]];
      expect(denied.metadata).toMatchObject({
        permissionAction: "read-private-key",
        route: "MCP tool certificate-manager.get-private-key"
      });
      expect(loggedEventTypes()).not.toContain(EventType.GET_CERT_PRIVATE_KEY);
    });
  });

  test("certificate-manager.list-application-profiles lists each attached profile with the enrollment methods turned on for it", async () => {
    const applicationId = "fb4276a8-07e9-4221-91bc-322faf5c4b7d";
    const listApplicationProfiles = vi.fn().mockResolvedValue([
      {
        applicationId,
        profileId: "profile-1",
        profileSlug: "web",
        profileDescription: "Web servers",
        apiConfigId: "api-config-1",
        estConfigId: null,
        acmeConfigId: "acme-config-1",
        scepConfigId: null,
        microsoftAutoenrollmentConfigId: null
      },
      {
        applicationId,
        profileId: "profile-2",
        profileSlug: "windows",
        profileDescription: null,
        apiConfigId: null,
        estConfigId: null,
        acmeConfigId: null,
        scepConfigId: null,
        microsoftAutoenrollmentConfigId: "autoenrollment-config-1"
      }
    ]);

    const result = await callTool(
      "certificate-manager.list-application-profiles",
      { applicationId },
      { pkiApplication: { listApplicationProfiles }, auditLog, telemetry },
      [OauthScope.CertificateManagerRead]
    );

    expect(listApplicationProfiles).toHaveBeenCalledWith(expect.objectContaining({ projectId, applicationId }));
    expect(output(result)).toEqual({
      profiles: [
        { id: "profile-1", name: "web", description: "Web servers", enrollmentMethods: ["api", "acme"] },
        { id: "profile-2", name: "windows", description: null, enrollmentMethods: ["microsoft-autoenrollment"] }
      ]
    });
  });

  test.each([
    ["certificate-manager.get-application", "getApplicationById", {}],
    ["certificate-manager.update-application", "updateApplication", { name: "web" }],
    ["certificate-manager.delete-application", "deleteApplication", {}],
    ["certificate-manager.list-application-profiles", "listApplicationProfiles", {}]
  ])("%s points an unknown application at certificate-manager.list-applications", async (tool, method, args) => {
    const applicationId = "fb4276a8-07e9-4221-91bc-322faf5c4b7d";
    const serviceCall = vi
      .fn()
      .mockRejectedValue(new NotFoundError({ message: `Application with id '${applicationId}' not found.` }));

    const result = await callTool(
      tool,
      { applicationId, ...args },
      { pkiApplication: { [method]: serviceCall }, auditLog, telemetry }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      `Application with ID '${applicationId}' not found. Find the right application with certificate-manager.list-applications.`
    );
  });

  test("certificate-manager.create-policy returns the saved rules as stored, without projectId", async () => {
    const savedPolicy = {
      id: "policy-id",
      projectId,
      name: "web",
      description: null,
      sans: [{ type: "dns_name", allowed: [" a.example.com "] }],
      validity: { max: "" },
      allowWildcardCertificates: false,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z")
    };
    const createPolicy = vi.fn().mockResolvedValue(savedPolicy);

    const result = await callTool(
      "certificate-manager.create-policy",
      { name: "web", validity: { max: "" } },
      { certificatePolicy: { createPolicy }, auditLog, telemetry }
    );

    expect(result.isError).toBeFalsy();
    const { projectId: omittedProjectId, ...expectedPolicy } = savedPolicy;
    expect(omittedProjectId).toBe(projectId);
    expect(output(result)).toEqual(JSON.parse(JSON.stringify(expectedPolicy)));
  });

  test("certificate-manager.create-application turns on API enrollment for each profile it attaches", async () => {
    const profileIds = ["2b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11", "3b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11"];
    const application = { id: "application-id", name: "web", description: null };
    const setApiEnrollment = vi.fn().mockResolvedValue({
      applicationName: "web",
      api: { id: "api-config-id", autoRenew: false, renewBeforeDays: null }
    });

    const result = await callTool(
      "certificate-manager.create-application",
      { name: "web", profileIds },
      {
        pkiApplication: { createApplication: vi.fn().mockResolvedValue(application) },
        pkiApplicationEnrollment: { setApiEnrollment },
        auditLog,
        telemetry
      }
    );

    expect(output(result)).toEqual(application);
    expect(setApiEnrollment.mock.calls.map(([{ profileId }]) => profileId as string)).toEqual(profileIds);
    expect(loggedEventTypes()).toEqual([
      EventType.CREATE_PKI_APPLICATION,
      EventType.SET_PKI_APPLICATION_API_ENROLLMENT,
      EventType.SET_PKI_APPLICATION_API_ENROLLMENT
    ]);
  });

  test("certificate-manager.create-application refuses more than 100 profiles", async () => {
    const createApplication = vi.fn();
    const profileIds = Array.from(
      { length: 101 },
      (_, index) => `2b0f2f9e-6c1a-4a53-a2f5-${String(index).padStart(12, "0")}`
    );

    const result = await callTool(
      "certificate-manager.create-application",
      { name: "web", profileIds },
      { pkiApplication: { createApplication }, auditLog, telemetry }
    );

    expect(result.isError).toBe(true);
    expect(createApplication).not.toHaveBeenCalled();
  });

  test("certificate-manager.create-application names the created application when API enrollment fails unexpectedly", async () => {
    const profileIds = ["2b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11"];

    const result = await callTool(
      "certificate-manager.create-application",
      { name: "web", profileIds },
      {
        pkiApplication: {
          createApplication: vi.fn().mockResolvedValue({ id: "application-id", name: "web", description: null })
        },
        pkiApplicationEnrollment: { setApiEnrollment: vi.fn().mockRejectedValue(new Error("connection reset")) },
        auditLog,
        telemetry
      }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      `Application 'web' was created with ID application-id, but API enrollment was not turned on for certificate profiles ${profileIds[0]}: Something went wrong. Turn on API enrollment for them on the application in Certificate Manager.`
    );
  });

  test("certificate-manager.create-application names the created application and the profiles left without API enrollment", async () => {
    const profileIds = ["2b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11", "3b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11"];
    const setApiEnrollment = vi
      .fn()
      .mockResolvedValueOnce({
        applicationName: "web",
        api: { id: "api-config-id", autoRenew: false, renewBeforeDays: null }
      })
      .mockRejectedValueOnce(new NotFoundError({ message: "Application with id 'application-id' not found." }));

    const result = await callTool(
      "certificate-manager.create-application",
      { name: "web", profileIds },
      {
        pkiApplication: {
          createApplication: vi.fn().mockResolvedValue({ id: "application-id", name: "web", description: null })
        },
        pkiApplicationEnrollment: { setApiEnrollment },
        auditLog,
        telemetry
      }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      `Application 'web' was created with ID application-id, but API enrollment was not turned on for certificate profiles ${profileIds[1]}: Application with id 'application-id' not found. Turn on API enrollment for them on the application in Certificate Manager.`
    );
    expect(loggedEventTypes()).toEqual([
      EventType.CREATE_PKI_APPLICATION,
      EventType.SET_PKI_APPLICATION_API_ENROLLMENT
    ]);
  });

  describe("certificate-manager.delete-certificate", () => {
    const certificateId = "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11";
    const cert = {
      id: certificateId,
      projectId,
      commonName: "app.example.com",
      serialNumber: "01",
      applicationId: null
    };
    const deleteCertificate = (deleteResult: Record<string, unknown>) =>
      callTool(
        "certificate-manager.delete-certificate",
        { certificateId },
        { certificate: { deleteCert: vi.fn().mockResolvedValue(deleteResult) }, auditLog, telemetry }
      );

    test("opens an approval request and leaves the certificate in place when a deletion policy applies", async () => {
      const result = await deleteCertificate({
        status: CertificateDeletionStatus.PendingApproval,
        cert,
        applicationName: null,
        approvalRequestId: "approval-id"
      });

      expect(output(result)).toEqual({
        status: CertificateDeletionStatus.PendingApproval,
        serialNumber: "01",
        approvalRequestId: "approval-id",
        nextStep:
          "The request waits for approval in Certificate Manager: https://app.example.com/organizations/org-id/cert-manager/approvals/approval-id?policyType=cert-deletion&from=root-requests"
      });
      expect(loggedEventTypes()).toEqual([EventType.REQUEST_CERT_DELETION]);
      expect(sentEvents()).not.toContain(PostHogEventTypes.CertificateDeleted);
    });

    test("records the deletion when no approval is required", async () => {
      const result = await deleteCertificate({
        status: CertificateDeletionStatus.Deleted,
        deletedCert: { ...cert, notAfter: new Date("2030-01-01T00:00:00Z"), source: null },
        applicationName: null,
        statusAtDeletion: CertStatus.ACTIVE
      });

      expect(output(result).status).toBe(CertificateDeletionStatus.Deleted);
      expect(loggedEventTypes()).toEqual([EventType.DELETE_CERT]);
      expect(sentEvents()).toContain(PostHogEventTypes.CertificateDeleted);
    });
  });

  describe("certificate-manager.delete-authority", () => {
    const certificateAuthorityId = "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11";
    const storedCa = (type: CaType) =>
      type === CaType.INTERNAL
        ? {
            id: certificateAuthorityId,
            projectId,
            internalCa: { id: "internal-ca-id" },
            externalCa: { id: null, type: null }
          }
        : {
            id: certificateAuthorityId,
            projectId,
            internalCa: { id: null },
            externalCa: { id: "external-ca-id", type }
          };
    const deleteAuthority = (deleteCertificateAuthority: ReturnType<typeof vi.fn>, type = CaType.INTERNAL) =>
      callTool(
        "certificate-manager.delete-authority",
        { certificateAuthorityId },
        {
          certificateAuthority: { getCaById: vi.fn().mockResolvedValue(storedCa(type)), deleteCertificateAuthority },
          auditLog,
          telemetry
        }
      );

    test.each([
      [
        "in another organization",
        vi.fn().mockResolvedValue(storedCa(CaType.INTERNAL)),
        vi.fn().mockRejectedValue(new NotFoundError({ message: "List them with GET /api/v1/cert-manager/ca." }))
      ],
      ["missing", vi.fn().mockRejectedValue(new NotFoundError({ message: "CA not found" })), vi.fn()]
    ])(
      "answers a certificate authority %s with the same not-found",
      async (_, getCaById, deleteCertificateAuthority) => {
        const result = await callTool(
          "certificate-manager.delete-authority",
          { certificateAuthorityId },
          { certificateAuthority: { getCaById, deleteCertificateAuthority }, auditLog, telemetry }
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(
          `Certificate authority with ID '${certificateAuthorityId}' not found. Find the right one with certificate-manager.list-authorities.`
        );
        expect(loggedEventTypes()).not.toContain(EventType.DELETE_CA);
      }
    );

    test("deletes a certificate authority from another Certificate Manager instance of the organization", async () => {
      const result = await callTool(
        "certificate-manager.delete-authority",
        { certificateAuthorityId },
        {
          certificateAuthority: {
            getCaById: vi.fn().mockResolvedValue({ ...storedCa(CaType.INTERNAL), projectId: "legacy-project" }),
            deleteCertificateAuthority: vi.fn().mockResolvedValue({
              id: certificateAuthorityId,
              name: "legacy-ca",
              projectId: "legacy-project",
              configuration: {}
            })
          },
          auditLog,
          telemetry
        }
      );

      expect(output(result)).toEqual({ id: certificateAuthorityId, name: "legacy-ca" });
    });

    test("reports the service's refusal and records no deletion when delete protection is on", async () => {
      const deleteCertificateAuthority = vi
        .fn()
        .mockRejectedValue(new BadRequestError({ message: "Turn off delete protection first" }));

      const result = await deleteAuthority(deleteCertificateAuthority);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Turn off delete protection first");
      expect(loggedEventTypes()).not.toContain(EventType.DELETE_CA);
    });

    test.each([CaType.INTERNAL, CaType.ACME])(
      "deletes a %s certificate authority with the type it is stored with and records it",
      async (type) => {
        const deleteCertificateAuthority = vi.fn().mockResolvedValue({
          id: "ca-id",
          name: "issuing-ca",
          projectId,
          type,
          configuration: {}
        });

        const result = await deleteAuthority(deleteCertificateAuthority, type);

        expect(deleteCertificateAuthority).toHaveBeenCalledWith(
          { id: certificateAuthorityId, type },
          expect.anything()
        );
        expect(output(result)).toEqual({ id: "ca-id", name: "issuing-ca" });
        expect(loggedEventTypes()).toEqual([EventType.DELETE_CA]);
        expect(sentEvents()).toContain(PostHogEventTypes.CaDeleted);
      }
    );
  });

  describe("certificate-manager.create-authority", () => {
    const parentCaId = "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11";
    const yearFromNow = (years: number) =>
      new Date(Math.floor(Date.now() / 1000) * 1000 + years * 365 * 86_400_000).toISOString();
    const internalConfiguration = {
      commonName: "Issuing CA",
      keyAlgorithm: CertKeyAlgorithm.RSA_2048,
      notAfter: yearFromNow(1)
    };
    const createdCa = {
      id: "ca-id",
      name: "issuing-ca",
      projectId,
      hasDeleteProtection: false,
      configuration: { dn: "CN=Issuing CA", activeCaCertId: null }
    };
    const signCertificate = async (notAfter: Date) => {
      x509.cryptoProvider.set(globalThis.crypto);
      const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
      const keys = await globalThis.crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
      const certificate = await x509.X509CertificateGenerator.createSelfSigned({
        name: "CN=Issuing CA",
        notBefore: new Date(),
        notAfter,
        keys,
        signingAlgorithm: alg
      });
      return certificate.toString("pem");
    };
    let signedCertificate = "";
    beforeAll(async () => {
      signedCertificate = await signCertificate(new Date(internalConfiguration.notAfter));
    });
    const createCa = (
      configuration: Record<string, unknown>,
      generateIntermediateCaCertificate = vi
        .fn()
        .mockImplementation(async () => ({ serialNumber: "02", certificate: signedCertificate }))
    ) => {
      const services = {
        certificateAuthority: {
          createCertificateAuthority: vi.fn().mockResolvedValue(createdCa),
          getCaById: vi.fn().mockResolvedValue({ status: CaStatus.PENDING_CERTIFICATE })
        },
        internalCertificateAuthority: { assertParentCanSignIntermediate: vi.fn(), generateIntermediateCaCertificate },
        auditLog,
        telemetry
      };
      const result = callTool(
        "certificate-manager.create-authority",
        { type: "internal", name: "issuing-ca", configuration },
        services
      );
      return { result, services };
    };

    test("signs an intermediate with its parent once it is created", async () => {
      const { result, services } = createCa({ ...internalConfiguration, type: "intermediate", parentCaId });

      const response = await result;

      expect(services.certificateAuthority.createCertificateAuthority).toHaveBeenCalledTimes(1);
      expect(services.internalCertificateAuthority.generateIntermediateCaCertificate).toHaveBeenCalledWith(
        expect.objectContaining({ caId: "ca-id", parentCaId })
      );
      expect(loggedEventTypes()).toContain(EventType.GENERATE_CA_CERTIFICATE);
      expect(output(response)).toMatchObject({ id: "ca-id", status: CaStatus.ACTIVE, parentCaId });
    });

    test("returns the notAfter of the signed intermediate certificate, not the requested one", async () => {
      const signedNotAfter = new Date(Date.parse(internalConfiguration.notAfter) - 60 * 60 * 1000);
      const certificate = await signCertificate(signedNotAfter);
      const { result } = createCa(
        { ...internalConfiguration, type: "intermediate", parentCaId },
        vi.fn().mockResolvedValue({ serialNumber: "02", certificate })
      );

      const response = await result;

      expect(output(response)).toMatchObject({ notAfter: signedNotAfter.toISOString() });
    });

    test("names the created certificate authority when its parent refuses to sign it", async () => {
      const { result } = createCa(
        { ...internalConfiguration, type: "intermediate", parentCaId },
        vi.fn().mockRejectedValue(new BadRequestError({ message: "Certificate authority 'root' is disabled." }))
      );

      const response = await result;

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain("ca-id");
      expect(response.content[0].text).toContain("is disabled.");
    });

    test("asks to turn off delete protection before deleting a certificate authority its parent did not sign", async () => {
      const response = await callTool(
        "certificate-manager.create-authority",
        {
          type: "internal",
          name: "issuing-ca",
          hasDeleteProtection: true,
          configuration: { ...internalConfiguration, type: "intermediate", parentCaId }
        },
        {
          certificateAuthority: {
            createCertificateAuthority: vi.fn().mockResolvedValue({ ...createdCa, hasDeleteProtection: true }),
            getCaById: vi.fn().mockResolvedValue({ status: CaStatus.PENDING_CERTIFICATE })
          },
          internalCertificateAuthority: {
            assertParentCanSignIntermediate: vi.fn(),
            generateIntermediateCaCertificate: vi
              .fn()
              .mockRejectedValue(new BadRequestError({ message: "Certificate authority 'root' is disabled." }))
          },
          auditLog,
          telemetry
        }
      );

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain(
        "or turn off its delete protection in Certificate Manager, delete it with certificate-manager.delete-authority and create it again."
      );
    });

    test("names the created certificate authority when signing fails unexpectedly", async () => {
      const response = await callTool(
        "certificate-manager.create-authority",
        {
          type: "internal",
          name: "issuing-ca",
          configuration: { ...internalConfiguration, type: "intermediate", parentCaId }
        },
        {
          certificateAuthority: {
            createCertificateAuthority: vi.fn().mockResolvedValue(createdCa),
            getCaById: vi.fn().mockResolvedValue({ status: CaStatus.PENDING_CERTIFICATE })
          },
          internalCertificateAuthority: {
            assertParentCanSignIntermediate: vi.fn(),
            generateIntermediateCaCertificate: vi.fn().mockRejectedValue(new Error("connection reset"))
          },
          auditLog,
          telemetry
        }
      );

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain(
        "was created with ID ca-id, but its parent did not sign it: Something went wrong."
      );
      expect(response.content[0].text).not.toContain("connection reset");
    });

    test("says the certificate authority is signed when only a step after signing fails", async () => {
      const response = await callTool(
        "certificate-manager.create-authority",
        {
          type: "internal",
          name: "issuing-ca",
          configuration: { ...internalConfiguration, type: "intermediate", parentCaId }
        },
        {
          certificateAuthority: {
            createCertificateAuthority: vi.fn().mockResolvedValue(createdCa),
            getCaById: vi.fn().mockResolvedValue({ status: CaStatus.ACTIVE })
          },
          internalCertificateAuthority: {
            assertParentCanSignIntermediate: vi.fn(),
            generateIntermediateCaCertificate: vi.fn().mockRejectedValue(new Error("connection reset"))
          },
          auditLog,
          telemetry
        }
      );

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toBe(
        "Certificate authority 'issuing-ca' was created with ID ca-id and signed by its parent, but finishing its setup failed: Something went wrong."
      );
    });

    test("keeps the refusal and records the denial when the parent is in another Certificate Manager instance", async () => {
      const recordPermissionDenied = vi.fn();
      const response = await callTool(
        "certificate-manager.create-authority",
        {
          type: "internal",
          name: "issuing-ca",
          configuration: { ...internalConfiguration, type: "intermediate", parentCaId }
        },
        {
          certificateAuthority: {
            createCertificateAuthority: vi.fn().mockResolvedValue(createdCa),
            getCaById: vi.fn().mockResolvedValue({ status: CaStatus.PENDING_CERTIFICATE })
          },
          internalCertificateAuthority: {
            assertParentCanSignIntermediate: vi.fn(),
            generateIntermediateCaCertificate: vi
              .fn()
              .mockRejectedValue(
                new ForbiddenRequestError({ message: "Intermediate and Parent CA must belong to the same project" })
              )
          },
          auditLog: { recordPermissionDenied, createAuditLog: vi.fn() },
          telemetry
        }
      );

      expect(response.content[0].text).toContain(
        "was created with ID ca-id, but its parent did not sign it: Intermediate and Parent CA must belong to the same project"
      );
      expect(recordPermissionDenied).toHaveBeenCalledTimes(1);
    });

    test("names the created certificate authority and records the denial when signing isn't allowed", async () => {
      const recordPermissionDenied = vi.fn();
      const services = {
        certificateAuthority: {
          createCertificateAuthority: vi.fn().mockResolvedValue(createdCa),
          getCaById: vi.fn().mockResolvedValue({ status: CaStatus.PENDING_CERTIFICATE })
        },
        internalCertificateAuthority: {
          assertParentCanSignIntermediate: vi.fn(),
          generateIntermediateCaCertificate: vi.fn().mockRejectedValue(
            new PermissionDeniedError({
              denial: { action: "sign-intermediate", subject: "certificate-authorities", matchedRules: [] } as never
            })
          )
        },
        auditLog: { recordPermissionDenied, createAuditLog },
        telemetry
      };

      const response = await callTool(
        "certificate-manager.create-authority",
        {
          type: "internal",
          name: "issuing-ca",
          configuration: { ...internalConfiguration, type: "intermediate", parentCaId }
        },
        services
      );

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain("ca-id");
      expect(response.content[0].text).toContain(
        "You are not allowed to sign-intermediate on certificate-authorities."
      );
      const [[denied]] = recordPermissionDenied.mock.calls as [[{ metadata: Record<string, unknown> }]];
      expect(denied.metadata).toMatchObject({ permissionAction: "sign-intermediate" });
    });

    test("creates no internal certificate authority with a status it can't honor", async () => {
      const createCertificateAuthority = vi.fn();

      const response = await callTool(
        "certificate-manager.create-authority",
        {
          type: "internal",
          name: "issuing-ca",
          status: CaStatus.DISABLED,
          configuration: { ...internalConfiguration, type: "root" }
        },
        { certificateAuthority: { createCertificateAuthority }, auditLog, telemetry }
      );

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain("Leave out status for an internal certificate authority.");
      expect(createCertificateAuthority).not.toHaveBeenCalled();
    });

    test("refuses an intermediate whose dates its parent can't sign, before creating it", async () => {
      const { result, services } = createCa({
        ...internalConfiguration,
        type: "intermediate",
        parentCaId,
        notBefore: yearFromNow(2)
      });

      const response = await result;

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain("must be after its notBefore date");
      expect(services.certificateAuthority.createCertificateAuthority).not.toHaveBeenCalled();
    });

    test("refuses an intermediate its parent can't sign, before creating it", async () => {
      const createCertificateAuthority = vi.fn();
      const assertParentCanSignIntermediate = vi
        .fn()
        .mockRejectedValue(new BadRequestError({ message: "notAfter is after the CA certificate's notAfter." }));

      const response = await callTool(
        "certificate-manager.create-authority",
        {
          type: "internal",
          name: "issuing-ca",
          configuration: { ...internalConfiguration, type: "intermediate", parentCaId }
        },
        {
          certificateAuthority: { createCertificateAuthority },
          internalCertificateAuthority: { assertParentCanSignIntermediate },
          auditLog,
          telemetry
        }
      );

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toBe("notAfter is after the CA certificate's notAfter.");
      expect(assertParentCanSignIntermediate).toHaveBeenCalledWith(
        expect.objectContaining({
          parentCaId,
          projectId,
          keyAlgorithm: internalConfiguration.keyAlgorithm,
          notAfter: internalConfiguration.notAfter,
          maxPathLength: -1
        })
      );
      expect(createCertificateAuthority).not.toHaveBeenCalled();
    });

    test("gives a root its certificate at creation, with no parent to sign it", async () => {
      const createCertificateAuthority = vi
        .fn()
        .mockResolvedValue({ ...createdCa, configuration: { dn: "CN=Root CA", activeCaCertId: "root-cert-id" } });
      const generateIntermediateCaCertificate = vi.fn();

      const response = await callTool(
        "certificate-manager.create-authority",
        { type: "internal", name: "issuing-ca", configuration: { ...internalConfiguration, type: "root" } },
        {
          certificateAuthority: { createCertificateAuthority },
          internalCertificateAuthority: { assertParentCanSignIntermediate: vi.fn(), generateIntermediateCaCertificate },
          auditLog,
          telemetry
        }
      );

      expect(output(response)).toMatchObject({ id: "ca-id", status: CaStatus.ACTIVE });
      const [createInput] = createCertificateAuthority.mock.calls[0] as [{ configuration: { notAfter?: string } }];
      expect(createInput.configuration.notAfter).toBe(internalConfiguration.notAfter);
      expect(generateIntermediateCaCertificate).not.toHaveBeenCalled();
    });

    test.each([
      {
        case: "an intermediate with a parent and no notAfter",
        configuration: {
          commonName: "Issuing CA",
          keyAlgorithm: CertKeyAlgorithm.RSA_2048,
          type: "intermediate",
          parentCaId
        }
      },
      { case: "a configuration the internal schema refuses", configuration: { type: "root", keyAlgorithm: "nope" } }
    ])("creates nothing for $case", async ({ configuration }) => {
      const { result, services } = createCa(configuration);

      const response = await result;

      expect(response.isError).toBe(true);
      expect(services.certificateAuthority.createCertificateAuthority).not.toHaveBeenCalled();
    });
  });

  describe("certificate-manager.create-sync", () => {
    const certificateNameSchema = "{{shortCertificateId}}";
    test.each([
      {
        case: "a host command in syncOptions",
        syncOptions: { certificateNameSchema, postSyncCommand: "systemctl reload nginx" },
        destinationConfig: { region: "us-east-1" }
      },
      {
        case: "a destination configuration the destination's schema refuses",
        syncOptions: { certificateNameSchema },
        destinationConfig: {}
      },
      {
        case: "an export format the destination doesn't take",
        syncOptions: { certificateNameSchema, exportFormat: PkiSyncExportFormat.Pkcs12 },
        destinationConfig: { region: "us-east-1" }
      }
    ])("creates nothing for $case", async ({ syncOptions, destinationConfig }) => {
      const createPkiSync = vi.fn();

      const response = await callTool(
        "certificate-manager.create-sync",
        {
          destination: PkiSync.AwsSecretsManager,
          name: "prod-sync",
          applicationId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11",
          connectionId: "1b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11",
          destinationConfig,
          syncOptions
        },
        { pkiSync: { createPkiSync }, auditLog, telemetry }
      );

      expect(response.isError).toBe(true);
      expect(createPkiSync).not.toHaveBeenCalled();
    });

    const windowsSync = {
      destination: PkiSync.WindowsServer,
      name: "iis-sync",
      applicationId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11",
      connectionId: "1b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11",
      destinationConfig: { destinationPath: "C:\\certs", host: "iis.example.com" },
      syncOptions: { certificateNameSchema }
    };

    test("creates no Windows Server sync without a password for its default PKCS#12 export", async () => {
      const createPkiSync = vi.fn();

      const response = await callTool("certificate-manager.create-sync", windowsSync, {
        pkiSync: { createPkiSync },
        auditLog,
        telemetry
      });

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain("A password is required when the export format is PKCS#12 or JKS");
      expect(createPkiSync).not.toHaveBeenCalled();
    });

    test("passes a keystore password to the sync service and never returns it", async () => {
      const createPkiSync = vi.fn().mockResolvedValue({
        id: "sync-id",
        name: "iis-sync",
        projectId,
        destination: PkiSync.WindowsServer,
        destinationConfig: windowsSync.destinationConfig,
        isAutoSyncEnabled: true
      });

      const response = await callTool(
        "certificate-manager.create-sync",
        { ...windowsSync, credentials: { exportPassword: "keystore-pass-123" } },
        { pkiSync: { createPkiSync }, auditLog, telemetry }
      );

      expect(response.isError, response.content[0].text).toBeFalsy();
      expect(createPkiSync).toHaveBeenCalledWith(
        expect.objectContaining({ credentials: { exportPassword: "keystore-pass-123" } }),
        expect.anything()
      );
      expect(response.content[0].text).not.toContain("keystore-pass-123");
      const auditCalls = createAuditLog.mock.calls as [{ event: { metadata: { hasCredentials?: boolean } } }][];
      expect(auditCalls.at(-1)?.[0].event.metadata.hasCredentials).toBe(true);
    });

    test.each([
      { case: "the certificates it holds", selection: { certificateIds: ["2b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11"] } },
      { case: "its filters", selection: { filters: { profileIds: ["3b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11"] } } }
    ])("passes $case to the sync service", async ({ selection }) => {
      const createPkiSync = vi.fn().mockResolvedValue({
        id: "sync-id",
        name: "prod-sync",
        projectId,
        destination: PkiSync.AwsCertificateManager,
        destinationConfig: { region: "us-east-1" },
        isAutoSyncEnabled: true
      });

      const response = await callTool(
        "certificate-manager.create-sync",
        {
          destination: PkiSync.AwsCertificateManager,
          name: "prod-sync",
          applicationId: "0b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11",
          connectionId: "1b0f2f9e-6c1a-4a53-a2f5-3a5a3f3f1c11",
          ...selection,
          destinationConfig: { region: "us-east-1" },
          syncOptions: { certificateNameSchema }
        },
        { pkiSync: { createPkiSync }, auditLog, telemetry }
      );

      expect(response.isError).toBeUndefined();
      expect(createPkiSync).toHaveBeenCalledWith(expect.objectContaining(selection), expect.anything());
    });
  });
});
