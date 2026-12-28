import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { initLogger } from "@app/lib/logger";

import { TResolvedService } from "../agent-vault-proxy/agent-vault-proxy-types";
import { sendUpstream, TMcpCallContext, TMcpExchange, TMcpOutbound } from "./exchange";
import { strictObject } from "./jsonrpc";
import { requestUpstream } from "./upstream";
import { mcpVersionMemoFactory, mcpVersionMemoKey } from "./version-memo";

vi.mock("./exchange", async (original) => ({
  ...(await original<typeof import("./exchange")>()),
  sendUpstream: vi.fn()
}));

const svc = { id: "service-1", name: "linear", mcp: { serverUrl: "https://mcp.linear.app/mcp" } } as TResolvedService;
const SERVER_URL = "https://mcp.linear.app/mcp";

const exchange = (msg: TMcpOutbound, overrides: Partial<TMcpExchange> = {}): TMcpExchange => ({
  method: msg.method,
  id: msg.id,
  decision: "brokered",
  status: 200,
  reply: strictObject(`{"jsonrpc":"2.0","id":${JSON.stringify(msg.id)},"result":{}}`),
  modernError: false,
  brokered: true,
  withheld: false,
  ...overrides
});

// A server that speaks only one era: the other gets a 400 that answers nothing, as a legacy server refuses a request it
// can't place.
const speaksOnly = (era: string) =>
  vi.mocked(sendUpstream).mockImplementation(async (_ctx, _svc, msg) =>
    msg.era === era
      ? exchange(msg)
      : exchange(msg, {
          status: 400,
          reply: strictObject(`{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Bad Request"}}`)
        })
  );

const createKeyStore = () => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: vi.fn(async (key: string) => items.get(key) ?? null),
    setItemWithExpiry: vi.fn(async (key: string, _ttl: number | string, value: string | number | Buffer) => {
      items.set(key, String(value));
      return "OK" as const;
    }),
    deleteItem: vi.fn(async (key: string) => (items.delete(key) ? 1 : 0))
  };
};

const ctx = {} as TMcpCallContext;
const call = { id: "av-1", method: "tools/call", params: { name: '"search"' }, name: "search" };
const options = { limit: 1024 };
const erasSent = () => vi.mocked(sendUpstream).mock.calls.map(([, , msg]) => msg.era);

beforeAll(() => {
  initLogger();
});

beforeEach(() => {
  vi.mocked(sendUpstream).mockReset();
});

describe("the upstream protocol version memo", () => {
  test("a server that answers 2026 is remembered with the URL it was learned from", async () => {
    const keyStore = createKeyStore();
    speaksOnly("modern");
    await requestUpstream(ctx, mcpVersionMemoFactory(keyStore), svc, call, options);
    expect(JSON.parse(keyStore.items.get(mcpVersionMemoKey(svc.id))!)).toEqual({
      version: "2026-07-28",
      url: SERVER_URL
    });
    expect(erasSent()).toEqual(["modern"]);
  });

  test("a 2025-only server is tried at 2026 once, then sent 2025 straight away", async () => {
    const keyStore = createKeyStore();
    const memo = mcpVersionMemoFactory(keyStore);
    speaksOnly("legacy");
    await requestUpstream(ctx, memo, svc, call, options);
    expect(erasSent()).toEqual(["modern", "legacy"]);
    // The version a server assumes when no header is sent, which is how the fallback goes out.
    expect(JSON.parse(keyStore.items.get(mcpVersionMemoKey(svc.id))!)).toEqual({
      version: "2025-03-26",
      url: SERVER_URL
    });
    expect(mcpVersionMemoKey(svc.id)).toBe("agent-vault-mcp-protocol:v1:service-1");

    vi.mocked(sendUpstream).mockClear();
    await requestUpstream(ctx, memo, svc, call, options);
    expect(erasSent()).toEqual(["legacy"]);
  });

  test("a remembered era for another URL is a miss", async () => {
    const keyStore = createKeyStore();
    keyStore.items.set(
      mcpVersionMemoKey(svc.id),
      JSON.stringify({ version: "2025-03-26", url: "https://old.example.com/mcp" })
    );
    speaksOnly("modern");
    await requestUpstream(ctx, mcpVersionMemoFactory(keyStore), svc, call, options);
    expect(erasSent()).toEqual(["modern"]);
    expect(JSON.parse(keyStore.items.get(mcpVersionMemoKey(svc.id))!)).toEqual({
      version: "2026-07-28",
      url: SERVER_URL
    });
  });

  test("an era-shaped failure of a remembered era returns that error and forgets it, so the next call learns again", async () => {
    const keyStore = createKeyStore();
    const memo = mcpVersionMemoFactory(keyStore);
    keyStore.items.set(mcpVersionMemoKey(svc.id), JSON.stringify({ version: "2026-07-28", url: SERVER_URL }));
    speaksOnly("legacy");
    const x = await requestUpstream(ctx, memo, svc, call, options);
    expect(x.status).toBe(400);
    expect(erasSent()).toEqual(["modern"]);
    expect(keyStore.items.has(mcpVersionMemoKey(svc.id))).toBe(false);

    vi.mocked(sendUpstream).mockClear();
    await requestUpstream(ctx, memo, svc, call, options);
    expect(erasSent()).toEqual(["modern", "legacy"]);
  });

  test("a tool that answers its own call with a 400 changes nothing", async () => {
    const keyStore = createKeyStore();
    keyStore.items.set(mcpVersionMemoKey(svc.id), JSON.stringify({ version: "2026-07-28", url: SERVER_URL }));
    vi.mocked(sendUpstream).mockImplementation(async (_ctx, _svc, msg) =>
      exchange(msg, {
        status: 400,
        reply: strictObject(`{"jsonrpc":"2.0","id":${JSON.stringify(msg.id)},"error":{"code":-32602,"message":"bad"}}`)
      })
    );
    await requestUpstream(ctx, mcpVersionMemoFactory(keyStore), svc, call, options);
    expect(erasSent()).toEqual(["modern"]);
    expect(keyStore.items.has(mcpVersionMemoKey(svc.id))).toBe(true);
  });

  test("a refusal the gateway or a hook made never says anything about the server's era", async () => {
    const keyStore = createKeyStore();
    vi.mocked(sendUpstream).mockImplementation(async (_ctx, _svc, msg) =>
      exchange(msg, { status: 404, decision: "blocked", code: "policy_blocked", reply: null })
    );
    await requestUpstream(ctx, mcpVersionMemoFactory(keyStore), svc, call, options);
    expect(erasSent()).toEqual(["modern"]);
    expect(keyStore.items.size).toBe(0);
  });

  test("the 2025 fallback carries no protocol version, so no MCP-Protocol-Version header is sent", async () => {
    const keyStore = createKeyStore();
    const memo = mcpVersionMemoFactory(keyStore);
    speaksOnly("legacy");
    await requestUpstream(ctx, memo, svc, call, options);
    await requestUpstream(ctx, memo, svc, call, options);
    const legacy = vi
      .mocked(sendUpstream)
      .mock.calls.map(([, , msg]) => msg)
      .filter((msg) => msg.era === "legacy");
    expect(legacy).toHaveLength(2);
    legacy.forEach((msg) => expect(msg.version).toBeUndefined());
  });

  test("any remembered 2025 version skips the 2026 attempt", async () => {
    const keyStore = createKeyStore();
    keyStore.items.set(mcpVersionMemoKey(svc.id), JSON.stringify({ version: "2025-06-18", url: SERVER_URL }));
    speaksOnly("legacy");
    await requestUpstream(ctx, mcpVersionMemoFactory(keyStore), svc, call, options);
    expect(erasSent()).toEqual(["legacy"]);
  });

  test.each([
    ["the shape an earlier build stored", JSON.stringify({ era: "legacy", url: SERVER_URL })],
    ["a version this release doesn't know", JSON.stringify({ version: "2099-01-01", url: SERVER_URL })],
    ["a version that isn't a string", JSON.stringify({ version: 20250326, url: SERVER_URL })],
    ["a value that isn't an object", "null"],
    ["a value that isn't JSON", "legacy"]
  ])("%s reads as a miss", async (_name, stored) => {
    const keyStore = createKeyStore();
    keyStore.items.set(mcpVersionMemoKey(svc.id), stored);
    speaksOnly("legacy");
    await requestUpstream(ctx, mcpVersionMemoFactory(keyStore), svc, call, options);
    expect(erasSent()).toEqual(["modern", "legacy"]);
    expect(JSON.parse(keyStore.items.get(mcpVersionMemoKey(svc.id))!)).toEqual({
      version: "2025-03-26",
      url: SERVER_URL
    });
  });

  test("a Redis failure is a miss", async () => {
    const keyStore = createKeyStore();
    keyStore.getItem.mockRejectedValue(new Error("down"));
    speaksOnly("modern");
    const x = await requestUpstream(ctx, mcpVersionMemoFactory(keyStore), svc, call, options);
    expect(x.status).toBe(200);
  });
});
