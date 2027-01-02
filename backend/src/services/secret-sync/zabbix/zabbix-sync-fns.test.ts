/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { safeRequestMock, blockLocalAndPrivateIpAddressesMock } = vi.hoisted(() => ({
  safeRequestMock: { post: vi.fn() },
  blockLocalAndPrivateIpAddressesMock: vi.fn()
}));

vi.mock("@app/lib/validator", () => ({
  safeRequest: safeRequestMock,
  blockLocalAndPrivateIpAddresses: blockLocalAndPrivateIpAddressesMock
}));

vi.mock("@app/services/secret-sync/secret-sync-fns", () => ({
  matchesSchema: (key: string, environment: string, schema?: string) => {
    if (!schema) return true;
    const compiled = schema.replaceAll("{{environment}}", environment);
    if (!compiled.includes("{{secretKey}}")) return key === compiled;
    const parts = compiled.split("{{secretKey}}");
    const prefix = parts[0];
    const suffix = parts[parts.length - 1];
    if (prefix && !key.startsWith(prefix)) return false;
    if (suffix && !key.endsWith(suffix)) return false;
    return key.length >= prefix.length + suffix.length;
  }
}));

/* eslint-disable import/first */
import { ZabbixSyncScope } from "./zabbix-sync-enums";
import { ZabbixSyncFns } from "./zabbix-sync-fns";
/* eslint-enable import/first */

type TStoredMacro = {
  macro: string;
  value: string;
  description?: string;
  type: number;
  globalmacroid?: string;
  hostmacroid?: string;
  hostid?: string;
};

const fakeZabbix = ({
  scope,
  hostId,
  macros
}: {
  scope: ZabbixSyncScope;
  hostId?: string;
  macros: { macro: string; value: string }[];
}) => {
  const idField = scope === ZabbixSyncScope.Host ? "hostmacroid" : "globalmacroid";
  let nextId = macros.length + 1;
  const store: TStoredMacro[] = macros.map((item, idx) => ({
    [idField]: String(idx + 1),
    ...(scope === ZabbixSyncScope.Host ? { hostid: hostId } : {}),
    macro: item.macro,
    value: item.value,
    description: "",
    type: 1
  }));
  const deletedIds: string[] = [];

  safeRequestMock.post.mockImplementation(async (_url: string, body: { method: string; params: any }) => {
    switch (body.method) {
      case "usermacro.get":
        return { data: { jsonrpc: "2.0", result: store.map((item) => ({ ...item })), id: 1 } };
      case "usermacro.create":
      case "usermacro.createglobal": {
        const id = String(nextId);
        nextId += 1;
        store.push({
          [idField]: id,
          ...(scope === ZabbixSyncScope.Host ? { hostid: body.params.hostid } : {}),
          macro: body.params.macro,
          value: body.params.value,
          description: body.params.description,
          type: body.params.type
        });
        return { data: { jsonrpc: "2.0", result: { [`${idField}s`]: [id] }, id: 1 } };
      }
      case "usermacro.update":
      case "usermacro.updateglobal": {
        const target = store.find((item) => item[idField] === body.params[idField]);
        if (target) target.value = body.params.value;
        return { data: { jsonrpc: "2.0", result: { [`${idField}s`]: [body.params[idField]] }, id: 1 } };
      }
      case "usermacro.delete":
      case "usermacro.deleteglobal": {
        for (const id of body.params as string[]) {
          deletedIds.push(id);
          const idx = store.findIndex((item) => item[idField] === id);
          if (idx !== -1) store.splice(idx, 1);
        }
        return { data: { jsonrpc: "2.0", result: { [`${idField}s`]: body.params }, id: 1 } };
      }
      default:
        throw new Error(`Unexpected Zabbix method: ${body.method}`);
    }
  });

  return {
    macros: () => store.map((item) => item.macro).sort(),
    deletedIds: () => deletedIds
  };
};

const syncWith = ({
  scope = ZabbixSyncScope.Global,
  hostId = "10501",
  environmentSlug = "prod",
  keySchema,
  disableSecretDeletion = false
}: {
  scope?: ZabbixSyncScope;
  hostId?: string;
  environmentSlug?: string;
  keySchema?: string;
  disableSecretDeletion?: boolean;
}) =>
  ({
    id: "sync-id",
    destination: "zabbix",
    connection: {
      credentials: {
        apiToken: "zabbix-token",
        instanceUrl: "https://zabbix.example.com"
      }
    },
    destinationConfig:
      scope === ZabbixSyncScope.Host ? { scope, hostId, hostName: "web-01", macroType: 1 } : { scope, macroType: 1 },
    environment: { slug: environmentSlug },
    syncOptions: { disableSecretDeletion, keySchema }
  }) as any;

const payloadOf = (secrets: Record<string, string>) =>
  ({
    flatten: () => Object.fromEntries(Object.entries(secrets).map(([key, value]) => [key, { value }]))
  }) as any;

describe("ZabbixSyncFns.syncSecrets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    blockLocalAndPrivateIpAddressesMock.mockResolvedValue(undefined);
  });

  it("deletes orphaned macros matching a prefix keySchema and preserves unmanaged macros", async () => {
    const zabbix = fakeZabbix({
      scope: ZabbixSyncScope.Global,
      macros: [
        { macro: "{$INF_ACTIVE}", value: "old" },
        { macro: "{$INF_ORPHAN}", value: "stale" },
        { macro: "{$UNMANAGED}", value: "keep" }
      ]
    });

    await ZabbixSyncFns.syncSecrets(syncWith({ keySchema: "INF_{{secretKey}}" }), payloadOf({ INF_ACTIVE: "new" }));

    expect(zabbix.macros()).toEqual(["{$INF_ACTIVE}", "{$UNMANAGED}"]);
    expect(zabbix.deletedIds()).toEqual(["2"]);
  });

  it("deletes orphaned host macros matching a suffix keySchema", async () => {
    const zabbix = fakeZabbix({
      scope: ZabbixSyncScope.Host,
      hostId: "10501",
      macros: [
        { macro: "{$ACTIVE_APP}", value: "v1" },
        { macro: "{$ORPHAN_APP}", value: "stale" },
        { macro: "{$UNMANAGED}", value: "keep" }
      ]
    });

    await ZabbixSyncFns.syncSecrets(
      syncWith({ scope: ZabbixSyncScope.Host, keySchema: "{{secretKey}}_APP" }),
      payloadOf({ ACTIVE_APP: "v2" })
    );

    expect(zabbix.macros()).toEqual(["{$ACTIVE_APP}", "{$UNMANAGED}"]);
    expect(zabbix.deletedIds()).toEqual(["2"]);
  });

  it("matches uppercase Zabbix macros when keySchema uses lowercase environment slugs", async () => {
    const zabbix = fakeZabbix({
      scope: ZabbixSyncScope.Global,
      macros: [
        { macro: "{$PROD_ACTIVE}", value: "v1" },
        { macro: "{$PROD_ORPHAN}", value: "stale" },
        { macro: "{$DEV_OTHER}", value: "keep" }
      ]
    });

    await ZabbixSyncFns.syncSecrets(
      syncWith({ environmentSlug: "prod", keySchema: "{{environment}}_{{secretKey}}" }),
      payloadOf({ prod_ACTIVE: "v2" })
    );

    expect(zabbix.macros()).toEqual(["{$DEV_OTHER}", "{$PROD_ACTIVE}"]);
    expect(zabbix.deletedIds()).toEqual(["2"]);
  });

  it("matches uppercase Zabbix macros when keySchema contains lowercase literal text", async () => {
    const zabbix = fakeZabbix({
      scope: ZabbixSyncScope.Global,
      macros: [
        { macro: "{$APP_ACTIVE}", value: "v1" },
        { macro: "{$APP_ORPHAN}", value: "stale" },
        { macro: "{$UNMANAGED}", value: "keep" }
      ]
    });

    await ZabbixSyncFns.syncSecrets(syncWith({ keySchema: "app_{{secretKey}}" }), payloadOf({ app_ACTIVE: "v2" }));

    expect(zabbix.macros()).toEqual(["{$APP_ACTIVE}", "{$UNMANAGED}"]);
    expect(zabbix.deletedIds()).toEqual(["2"]);
  });

  it("does not delete orphaned macros when disableSecretDeletion is enabled", async () => {
    const zabbix = fakeZabbix({
      scope: ZabbixSyncScope.Global,
      macros: [
        { macro: "{$INF_ACTIVE}", value: "v1" },
        { macro: "{$INF_ORPHAN}", value: "stale" }
      ]
    });

    await ZabbixSyncFns.syncSecrets(
      syncWith({ keySchema: "INF_{{secretKey}}", disableSecretDeletion: true }),
      payloadOf({ INF_ACTIVE: "v2" })
    );

    expect(zabbix.macros()).toEqual(["{$INF_ACTIVE}", "{$INF_ORPHAN}"]);
    expect(zabbix.deletedIds()).toEqual([]);
  });
});
