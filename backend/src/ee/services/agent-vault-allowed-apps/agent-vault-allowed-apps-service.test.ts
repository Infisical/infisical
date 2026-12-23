import { describe, expect, test, vi } from "vitest";

import { PgSqlLock } from "@app/keystore/keystore";
import { BadRequestError } from "@app/lib/errors";

import { agentVaultAllowedAppsServiceFactory } from "./agent-vault-allowed-apps-service";

const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CHATGPT = "https://chatgpt.com/oauth/abc/client.json";
const CODEX = "https://chatgpt.com/oauth/codex/client.json";
const UNKNOWN = "https://mybot.dev/client.json";

const ALL_KNOWN = { claude: true, "claude-code": true, chatgpt: true, codex: true, vscode: true };

const setup = ({
  stored = undefined as Record<string, unknown> | undefined,
  connectedClientIds = [] as string[],
  canEdit = true,
  canRevokeAny = true,
  rootOrgId = ORG_ID
} = {}) => {
  const calls: string[] = [];
  const tx = {
    raw: vi.fn(async (sql: string) => {
      calls.push(sql);
    })
  };
  const findByProjectId = vi.fn(async () => stored);
  const upsert = vi.fn(async (rows: Record<string, unknown>[]) => rows);
  const lockMcpGatewaysInProjectForShare = vi.fn(async () => {
    calls.push("lock gateways");
  });
  const findActiveAppClientIds = vi.fn(async () => connectedClientIds);
  const revokeActiveByOauthClientIds = vi.fn(async (): Promise<string[]> => []);
  const setItemWithExpiry = vi.fn(async () => "OK" as const);
  const assert = vi.fn(({ action, subject }: { action: string; subject: string }) => {
    if (subject === "settings" && action === "edit" && !canEdit) throw new Error("forbidden");
    if (action === "revoke-any" && !canRevokeAny) throw new Error("forbidden");
  });
  const service = agentVaultAllowedAppsServiceFactory({
    agentVaultAllowedAppConfigDAL: {
      transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
      findByProjectId,
      upsert
    } as never,
    agentVaultProxyDAL: { lockMcpGatewaysInProjectForShare },
    agentVaultSessionDAL: { findActiveAppClientIds, revokeActiveByOauthClientIds },
    accessBundlePermissionService: {
      getAgentVaultPermission: async () => ({ permission: { assert } }) as never
    },
    keyStore: { setItemWithExpiry }
  });
  const ctx = { principal: { type: "user", id: "user-1" }, org: { id: ORG_ID, rootOrgId } } as never;
  return {
    calls,
    tx,
    assert,
    upsert,
    findByProjectId,
    lockMcpGatewaysInProjectForShare,
    revokeActiveByOauthClientIds,
    setItemWithExpiry,
    get: () => service.getAllowedApps({ projectId: PROJECT_ID, ctx }),
    update: (patch: Record<string, unknown>) => service.updateAllowedApps({ projectId: PROJECT_ID, ctx, ...patch })
  };
};

describe("reading allowed apps", () => {
  test("needs settings read, and reports everything allowed with nothing saved", async () => {
    const { get, assert } = setup();
    const result = await get();
    expect(assert).toHaveBeenCalledWith({ action: "read", subject: "settings" });
    expect(result.allowOtherApps).toBe(true);
    expect(result.apps.every((app) => app.allowed)).toBe(true);
  });
});

describe("saving allowed apps", () => {
  test("takes the project's lock before locking its MCP gateways, both before reading the config", async () => {
    const { update, calls, findByProjectId, tx } = setup();
    await update({ apps: { chatgpt: false } });
    expect(calls).toEqual(["SELECT pg_advisory_xact_lock(?)", "lock gateways"]);
    expect(tx.raw).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock(?)", [
      PgSqlLock.AgentVaultAllowedApps(PROJECT_ID)
    ]);
    expect(findByProjectId).toHaveBeenCalledWith(PROJECT_ID, { tx });
  });

  test("the first save stores every recognized app", async () => {
    const { update, upsert, tx } = setup();
    const result = await update({ apps: { chatgpt: false } });
    expect(upsert).toHaveBeenCalledWith(
      [{ projectId: PROJECT_ID, apps: { ...ALL_KNOWN, chatgpt: false }, allowOtherApps: true }],
      "projectId",
      tx
    );
    expect(result.allowedApps.apps.find((app) => app.key === "chatgpt")?.allowed).toBe(false);
    expect(result.changes).toEqual({ apps: { chatgpt: false } });
  });

  test("a later save writes only what it sends", async () => {
    const { update, upsert } = setup({ stored: { apps: { claude: true }, allowOtherApps: true } });
    await update({ allowOtherApps: false });
    expect(upsert).toHaveBeenCalledWith(
      [{ projectId: PROJECT_ID, apps: { claude: true }, allowOtherApps: false }],
      "projectId",
      expect.anything()
    );
  });

  test("revokes every connected app blocked under the new config in one write, and reports how many", async () => {
    const { update, revokeActiveByOauthClientIds, setItemWithExpiry, tx } = setup({
      stored: { apps: { ...ALL_KNOWN, codex: false }, allowOtherApps: true },
      connectedClientIds: [CLAUDE, CHATGPT, CODEX, UNKNOWN]
    });
    revokeActiveByOauthClientIds.mockResolvedValueOnce(["session-1", "session-2", "session-3"]);
    const result = await update({ allowOtherApps: false });
    expect(result.disconnectedAppSessionCount).toBe(3);
    expect(setItemWithExpiry).toHaveBeenCalledTimes(3);
    expect(setItemWithExpiry).toHaveBeenCalledWith("agent-vault-mcp-revoked:session-1", 300, "1");
    expect(revokeActiveByOauthClientIds).toHaveBeenCalledTimes(1);
    expect(revokeActiveByOauthClientIds).toHaveBeenCalledWith(
      { projectId: PROJECT_ID, oauthClientIds: [CODEX, UNKNOWN] },
      expect.any(Date),
      tx
    );
  });

  test("revokes nothing when every connected app is still allowed", async () => {
    const { update, revokeActiveByOauthClientIds } = setup({ connectedClientIds: [CLAUDE] });
    await update({ apps: { chatgpt: false } });
    expect(revokeActiveByOauthClientIds).toHaveBeenCalledWith(
      { projectId: PROJECT_ID, oauthClientIds: [] },
      expect.any(Date),
      expect.anything()
    );
  });

  test("needs settings edit and revoking any session", async () => {
    const noEdit = setup({ canEdit: false });
    await expect(noEdit.update({ allowOtherApps: false })).rejects.toThrow("forbidden");
    expect(noEdit.upsert).not.toHaveBeenCalled();

    const noRevoke = setup({ canRevokeAny: false });
    await expect(noRevoke.update({ allowOtherApps: false })).rejects.toThrow("forbidden");
    expect(noRevoke.upsert).not.toHaveBeenCalled();
  });

  test("is refused in a sub-organization's project before anything is locked", async () => {
    const { update, tx } = setup({ rootOrgId: "root-org" });
    await expect(update({ allowOtherApps: false })).rejects.toThrow(BadRequestError);
    expect(tx.raw).not.toHaveBeenCalled();
  });
});
