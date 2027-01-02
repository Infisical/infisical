import { createMongoAbility, ForbiddenError } from "@casl/ability";
import { z } from "zod";

import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TTelemetryEvent } from "@app/domains/platform/telemetry-core/ce/module";
import { UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { AuthMode } from "@app/lib/auth/actor-types";
import { ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import { createMcpToolContext } from "./mcp-tool-fns";

vi.mock("@app/lib/request-context/oauth-delegation", () => ({ isScopeNarrowedRequest: () => true }));
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn() } }));

type TToolResult = { isError?: boolean; content: { text: string }[] };

const SESSION_LAST_USED = new Date("2026-11-30T09:00:00Z");

const callTool = async ({
  run,
  args = { projectId: "project-id" },
  resolveDenialProjectId,
  getOrgPermission = vi.fn().mockResolvedValue({}),
  assertOrgMcpAccess = vi.fn().mockResolvedValue(undefined),
  markSessionUsed = vi.fn().mockResolvedValue(undefined)
}: {
  run: () => Promise<unknown>;
  args?: Record<string, unknown>;
  resolveDenialProjectId?: () => Promise<string | null>;
  getOrgPermission?: () => Promise<unknown>;
  assertOrgMcpAccess?: () => Promise<void>;
  markSessionUsed?: (sessionId: string, lastUsed: Date) => Promise<void>;
}) => {
  const recordPermissionDenied = vi.fn().mockResolvedValue(undefined);
  let handler: ((args: Record<string, unknown>) => Promise<TToolResult>) | undefined;
  const mcpServer = {
    registerTool: (_name: string, _config: unknown, callback: typeof handler) => {
      handler = callback;
    }
  };
  const server = {
    services: {
      auditLog: { recordPermissionDenied },
      orgPermissionService: { getOrgPermission }
    }
  };
  const req = {
    method: "POST",
    auditLogInfo: { ipAddress: "203.0.113.1" },
    actor: { type: "user", id: "user-id", orgId: "org-id", authMethod: null },
    auth: { authMode: AuthMode.OAUTH, tokenVersionId: "session-id", sessionLastUsed: SESSION_LAST_USED }
  };

  const { registerTool } = createMcpToolContext(server as never, req as never, mcpServer as never, [], {
    mcpAccessService: { assertOrgMcpAccess },
    sessionService: { markSessionUsed }
  });
  registerTool(
    "secrets-management.create-project",
    { description: "", inputSchema: z.object({}), annotations: {} },
    run,
    { resolveDenialProjectId }
  );

  const result = await handler!(args);
  await new Promise(setImmediate);
  return { result, recordPermissionDenied };
};

const callFailingTool = (error: unknown) => callTool({ run: () => Promise.reject(error) });

const caslDenial = () => {
  try {
    ForbiddenError.from(createMongoAbility([])).throwUnlessCan("create", "secrets");
  } catch (error) {
    return error;
  }
};

describe("MCP tool refusals", () => {
  test("a ForbiddenRequestError is recorded as a permission denial", async () => {
    const { result, recordPermissionDenied } = await callFailingTool(
      new ForbiddenRequestError({ message: "You don't have permission to create a project" })
    );

    expect(result).toEqual({
      content: [{ type: "text", text: "You don't have permission to create a project" }],
      isError: true
    });
    expect(recordPermissionDenied).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org-id",
        projectId: "project-id",
        metadata: { errorName: "ForbiddenError", route: "MCP tool secrets-management.create-project", method: "POST" }
      })
    );
  });

  test("a refusal from a tool that takes no projectId is recorded in the project its tool names", async () => {
    const { recordPermissionDenied } = await callTool({
      run: () => Promise.reject(caslDenial()),
      args: { certificateId: "certificate-id" },
      resolveDenialProjectId: () => Promise.resolve("cert-manager-project-id")
    });

    expect(recordPermissionDenied).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org-id", projectId: "cert-manager-project-id" })
    );
  });

  test("a refusal is still recorded when its project can't be looked up", async () => {
    const resolveDenialProjectId = vi.fn().mockRejectedValue(new Error("database unavailable"));

    const { recordPermissionDenied } = await callTool({
      run: () => Promise.reject(caslDenial()),
      args: { certificateId: "certificate-id" },
      resolveDenialProjectId
    });

    expect(resolveDenialProjectId).toHaveBeenCalledTimes(1);
    expect(recordPermissionDenied).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org-id", projectId: undefined })
    );
  });

  test("a CASL denial is recorded with the permission it names", async () => {
    const { recordPermissionDenied } = await callFailingTool(caslDenial());

    const [[denial]] = recordPermissionDenied.mock.calls as [[{ metadata: Record<string, unknown> }]];
    expect(denial.metadata).toMatchObject({
      permissionAction: "create",
      permissionSubject: "secrets",
      route: "MCP tool secrets-management.create-project"
    });
  });

  test("an error that isn't a refusal is not recorded", async () => {
    const { result, recordPermissionDenied } = await callFailingTool(new NotFoundError({ message: "Not found" }));

    expect(result.isError).toBe(true);
    expect(recordPermissionDenied).not.toHaveBeenCalled();
  });

  test("a domain error is reported with its own message", async () => {
    const { result } = await callFailingTool(new EntityNotFoundError({ message: "Project with ID 'p' not found" }));

    expect(result.content[0].text).toBe("Project with ID 'p' not found");
  });

  test("input a service validates itself is reported with the fields it names", async () => {
    const { error } = z.object({ host: z.string(), port: z.number() }).safeParse({ port: "5432" });
    const { result } = await callFailingTool(error);

    expect(result).toEqual({
      content: [{ type: "text", text: "Invalid input: host: Required; port: Expected number, received string" }],
      isError: true
    });
  });

  test("a user the org check refuses, such as under newly enforced SSO, never reaches the tool", async () => {
    const run = vi.fn();
    const { result, recordPermissionDenied } = await callTool({
      run,
      getOrgPermission: () =>
        Promise.reject(new ForbiddenRequestError({ message: "Your organization requires logging in with SSO" }))
    });

    expect(run).not.toHaveBeenCalled();
    expect(result).toEqual({
      content: [{ type: "text", text: "Your organization requires logging in with SSO" }],
      isError: true
    });
    expect(recordPermissionDenied).toHaveBeenCalled();
  });

  test("while an admin has MCP access turned off, no tool runs, the user is told why, and no denial is recorded", async () => {
    const run = vi.fn();
    const { result, recordPermissionDenied } = await callTool({
      run,
      assertOrgMcpAccess: () =>
        Promise.reject(
          new PermissionDeniedError({
            message:
              "MCP access is turned off for the organization Acme Corp. An organization admin can turn it back on in Organization Settings."
          })
        )
    });

    expect(run).not.toHaveBeenCalled();
    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: "MCP access is turned off for the organization Acme Corp. An organization admin can turn it back on in Organization Settings."
        }
      ],
      isError: true
    });
    expect(recordPermissionDenied).not.toHaveBeenCalled();
  });

  test("an org that no longer exists is reported by name, not as a failure", async () => {
    const run = vi.fn();
    const { result } = await callTool({
      run,
      assertOrgMcpAccess: () =>
        Promise.reject(new EntityNotFoundError({ message: "Organization with ID 'org-id' not found" }))
    });

    expect(run).not.toHaveBeenCalled();
    expect(result).toEqual({
      content: [{ type: "text", text: "Organization with ID 'org-id' not found" }],
      isError: true
    });
  });
});

describe("MCP connection last used", () => {
  test("a tool call marks the connection's session used", async () => {
    const markSessionUsed = vi.fn().mockResolvedValue(undefined);
    await callTool({ run: async () => ({}), markSessionUsed });

    expect(markSessionUsed).toHaveBeenCalledWith("session-id", SESSION_LAST_USED);
  });

  test("a call refused because MCP access is off doesn't count as use", async () => {
    const markSessionUsed = vi.fn().mockResolvedValue(undefined);
    await callTool({
      run: async () => ({}),
      markSessionUsed,
      assertOrgMcpAccess: () => Promise.reject(new PermissionDeniedError({ message: "MCP access is turned off" }))
    });

    expect(markSessionUsed).not.toHaveBeenCalled();
  });

  test("a call from a user the org check refuses, such as a removed member, doesn't count as use", async () => {
    const markSessionUsed = vi.fn().mockResolvedValue(undefined);
    await callTool({
      run: async () => ({}),
      markSessionUsed,
      getOrgPermission: () => Promise.reject(new ForbiddenRequestError({ message: "User is not a member" }))
    });

    expect(markSessionUsed).not.toHaveBeenCalled();
  });

  test("failing to record use doesn't fail the tool call", async () => {
    const { result } = await callTool({
      run: async () => ({ ok: true }),
      markSessionUsed: () => Promise.reject(new Error("database unavailable"))
    });

    expect(result).toEqual({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] });
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalled());
  });
});

describe("MCP analytics", () => {
  test("every event a tool sends is tagged with the remote MCP channel", async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    const server = { services: { telemetry: { record } } };
    const req = { auditLogInfo: {}, actor: { type: "user", id: "user-id", orgId: "org-id" } };
    const { sendEvent } = createMcpToolContext(server as never, req as never, {} as never, [], {} as never);
    const event: TTelemetryEvent = {
      distinctId: "user-id",
      organizationId: "org-id",
      event: TelemetryEventType.EnvironmentCreated,
      properties: { projectId: "project-id", environmentName: "Staging", environmentSlug: "staging" }
    };

    await sendEvent(event);

    expect(record).toHaveBeenCalledWith({ ...event, channel: UserAgentType.REMOTE_MCP });
  });
});
