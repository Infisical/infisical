import http from "node:http";
import { Readable } from "node:stream";

import { beforeEach, describe, expect, test, vi } from "vitest";

import { openSafeHttpsStream } from "@app/lib/validator/safe-request";

import { TResolvedService } from "../agent-vault-proxy/agent-vault-proxy-types";
import { hashManagedMcpToken } from "./auth-cache";
import {
  countsAsBrokered,
  EXCHANGE_CODE,
  maskerFor,
  newOutboundId,
  readJsonReply,
  readStreamReply,
  sendUpstream,
  TMcpCallContext,
  TMcpOutbound,
  TReplyReader
} from "./exchange";
import { MCP_MASKING_WITHHELD_REASONS, TMcpMaskJob, TMcpMaskResult } from "./masking";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@app/lib/validator/safe-request", async (original) => ({
  ...(await original<typeof import("@app/lib/validator/safe-request")>()),
  openSafeHttpsStream: vi.fn()
}));

const EMAIL = String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`;
const LIMIT = 2 * 1024 * 1024;

const upstreamReply = (body: string | Buffer[], contentType = "application/json", statusCode = 200) =>
  Object.assign(Readable.from(typeof body === "string" ? [Buffer.from(body)] : body), {
    statusCode,
    headers: { "content-type": contentType }
  }) as unknown as http.IncomingMessage;

const reader = (overrides: Partial<TReplyReader> = {}): TReplyReader => ({
  mask: null,
  id: "av-1",
  limit: LIMIT,
  chargeMasking: vi.fn(),
  ...overrides
});

const REPLY = `{"jsonrpc":"2.0","id":"av-1","result":{"owner":"ada@acme.com"}}`;

describe("reading a server's event stream", () => {
  // Each `data:` line used to copy every line before it: 100,000 of them held the event loop for 11 seconds.
  test("200,000 empty data lines before the reply are read in well under a second", async () => {
    const stream = `${"data:\n".repeat(200_000)}data: ${REPLY}\n\n`;
    const started = performance.now();
    const msg = await readStreamReply(upstreamReply(stream, "text/event-stream"), reader());
    expect(performance.now() - started).toBeLessThan(1000);
    expect(msg.get("result")).toBe(`{"owner":"ada@acme.com"}`);
  });

  test("the same lines split across many chunks, with blank lines between events, read as quickly", async () => {
    const chunks: Buffer[] = [];
    for (let i = 0; i < 200; i += 1) chunks.push(Buffer.from("\n".repeat(500) + "data:\n".repeat(500)));
    chunks.push(Buffer.from(`\ndata: ${REPLY}\n\n`));
    const started = performance.now();
    const msg = await readStreamReply(upstreamReply(chunks, "text/event-stream"), reader());
    expect(performance.now() - started).toBeLessThan(1000);
    expect(msg.get("id")).toBe(`"av-1"`);
  });

  test("an event's data lines are joined in order", async () => {
    const stream = `data: {"jsonrpc":"2.0",\ndata: "id":"av-1",\ndata: "result":{"a":1}}\n\n`;
    const msg = await readStreamReply(upstreamReply(stream, "text/event-stream"), reader());
    expect(msg.get("result")).toBe(`{"a":1}`);
  });

  test("every event is masked through the pool before it is read, and its time charged", async () => {
    const mask = vi.fn(async (data: string): Promise<TMcpMaskResult> => ({
      outcome: { masked: true, body: data.replace("ada@acme.com", "[MASKED]") },
      chargedMs: 7
    }));
    const chargeMasking = vi.fn();
    const progress = `{"jsonrpc":"2.0","method":"notifications/progress","params":{"message":"ada@acme.com"}}`;
    const onProgress = vi.fn();
    const stream = `data: ${progress}\n\ndata: ${REPLY}\n\n`;
    const msg = await readStreamReply(
      upstreamReply(stream, "text/event-stream"),
      reader({ mask, chargeMasking, onProgress })
    );
    expect(mask.mock.calls).toEqual([
      [progress, "event"],
      [REPLY, "event"]
    ]);
    expect(onProgress).toHaveBeenCalledWith(`{"message":"[MASKED]"}`);
    expect(msg.get("result")).toBe(`{"owner":"[MASKED]"}`);
    expect(chargeMasking.mock.calls).toEqual([[7], [7]]);
  });

  test("an event the pool withholds ends the read as withheld, with nothing of the event passed on", async () => {
    const mask = vi.fn(async (): Promise<TMcpMaskResult> => ({
      outcome: { withheld: true, reason: MCP_MASKING_WITHHELD_REASONS.tooSlow },
      chargedMs: 15_000
    }));
    const chargeMasking = vi.fn();
    await expect(
      readStreamReply(upstreamReply(`data: ${REPLY}\n\n`, "text/event-stream"), reader({ mask, chargeMasking }))
    ).rejects.toMatchObject({ withheld: true, reason: MCP_MASKING_WITHHELD_REASONS.tooSlow });
    expect(chargeMasking).toHaveBeenCalledWith(15_000);
  });

  test("a reply past the element cap is refused before anything is sent to be masked", async () => {
    const mask = vi.fn();
    const body = `{"jsonrpc":"2.0","id":"av-1","result":[${"0,".repeat(250_001)}0]}`;
    await expect(readJsonReply(upstreamReply(body), reader({ mask }))).rejects.toMatchObject({
      reason: "reply too large",
      withheld: false
    });
    expect(mask).not.toHaveBeenCalled();
  });
});

describe("outbound ids", () => {
  test("are random, so a server can't count other traffic from the gaps between its own", () => {
    const ids = Array.from({ length: 100 }, () => newOutboundId());
    expect(new Set(ids).size).toBe(100);
    ids.forEach((id) => expect(id).toMatch(/^av-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
    expect(newOutboundId("avp")).toMatch(/^avp-[0-9a-f-]{36}$/);
  });
});

describe("a service's masking rules", () => {
  const service = (responseMasking: TResolvedService["responseMasking"]) =>
    ({ id: "service-1", responseMasking }) as TResolvedService;

  test("are checked in the API process and named by a key that changes with them", () => {
    expect(maskerFor(service(null))).toBeNull();
    const rules = { patterns: [EMAIL], jsonKeys: ["password"], cardNumbers: false };
    const masking = maskerFor(service(rules));
    expect(masking).toEqual({ rulesKey: expect.stringMatching(/^[0-9a-f]{64}$/) as string, rules });
    expect(maskerFor(service({ ...rules }))).toBe(masking);
    const other = maskerFor(service({ ...rules, cardNumbers: true }));
    expect(other).not.toBe("unavailable");
    expect((other as { rulesKey: string }).rulesKey).not.toBe((masking as { rulesKey: string }).rulesKey);
  });

  test("that don't compile refuse the service", () => {
    expect(maskerFor(service({ patterns: ["("], jsonKeys: [], cardNumbers: false }))).toBe("unavailable");
  });
});

describe("sendUpstream", () => {
  const destination = vi.fn<(rootOrgId: string, host: string) => Promise<boolean>>(async () => true);
  const budget = { hasRoom: vi.fn(async () => true), charge: vi.fn() };
  const maskPool = {
    hasRoom: vi.fn<(rootOrgId: string) => boolean>(() => true),
    mask: vi.fn(async (job: TMcpMaskJob): Promise<TMcpMaskResult> => ({
      outcome: { masked: true, body: job.data.replace("ada@acme.com", "[MASKED]") },
      chargedMs: 12
    }))
  };
  const refreshCredential = vi.fn();
  const rejectedTokens = new Set<string>();
  const rejectedRefreshMemo = {
    has: vi.fn(async (serviceId: string, tokenHash: string) => rejectedTokens.has(`${serviceId}:${tokenHash}`)),
    remember: vi.fn(async (serviceId: string, tokenHash: string) => {
      rejectedTokens.add(`${serviceId}:${tokenHash}`);
    })
  };

  const ctx = () =>
    ({
      gateway: { id: "gateway-1", orgId: "org-1", rootOrgId: "root-org-1", projectId: "project-1" },
      auth: { resolved: { sessionLogs: { enabled: false }, sessionId: "session-1", session: { actor: {} } } },
      token: "token",
      isFreeTier: false,
      signal: new AbortController().signal,
      deps: {
        rateWindows: { destination },
        callSlots: { runInPodSlot: async <T>(_org: string, work: () => Promise<T>) => ({ value: await work() }) },
        maskingBudget: budget,
        dns: { resolverFor: () => async () => [] },
        rejectedRefreshMemo,
        maskPool,
        authCache: { put: vi.fn() },
        sessionLogs: { record: vi.fn() },
        agentVaultProxyService: { refreshCredential, reportMissingScopes: vi.fn() }
      },
      log: { upstreamRequests: 0, upstreamRefused: 0 }
    }) as unknown as TMcpCallContext;

  const svc = (overrides: Partial<TResolvedService> = {}) =>
    ({
      id: "service-1",
      name: "linear",
      accessBundleName: null,
      hostPattern: "mcp.linear.app",
      mcp: { serverUrl: "https://mcp.linear.app/mcp" },
      allowedMethods: null,
      allowedPathPrefixes: null,
      credential: { type: "passthrough" },
      customHeaders: [],
      substitutions: [],
      personalValuesMissing: false,
      responseMasking: { patterns: [EMAIL], jsonKeys: [], cardNumbers: false },
      ...overrides
    }) as unknown as TResolvedService;

  const call: TMcpOutbound = { id: "av-1", method: "tools/list", params: null, era: "modern" as TMcpOutbound["era"] };

  beforeEach(() => {
    vi.mocked(openSafeHttpsStream).mockReset();
    destination.mockClear();
    budget.charge.mockClear();
    maskPool.mask.mockClear();
    maskPool.hasRoom.mockReset().mockReturnValue(true);
    refreshCredential.mockReset();
    rejectedTokens.clear();
  });

  test("masks the reply in the pool for the gateway's root org and charges what the pool says", async () => {
    vi.mocked(openSafeHttpsStream).mockResolvedValue(upstreamReply(REPLY));
    const x = await sendUpstream(ctx(), svc(), call, { limit: LIMIT });
    expect(x.status).toBe(200);
    expect(x.withheld).toBe(false);
    expect(x.reply?.get("result")).toBe(`{"owner":"[MASKED]"}`);
    expect(maskPool.mask).toHaveBeenCalledTimes(1);
    const job = maskPool.mask.mock.calls[0][0];
    expect(job).toMatchObject({
      rootOrgId: "root-org-1",
      kind: "body",
      data: REPLY,
      rules: { patterns: [EMAIL], jsonKeys: [], cardNumbers: false }
    });
    expect(job.rulesKey).toMatch(/^[0-9a-f]{64}$/);
    expect(job.signal).toBeInstanceOf(AbortSignal);
    expect(budget.charge).toHaveBeenCalledWith("root-org-1", 12);
  });

  test("a reply the pool had to kill is withheld, and five times the limit is charged to the org", async () => {
    vi.mocked(openSafeHttpsStream).mockResolvedValue(upstreamReply(REPLY));
    maskPool.mask.mockResolvedValueOnce({
      outcome: { withheld: true, reason: MCP_MASKING_WITHHELD_REASONS.tooSlow },
      chargedMs: 15_000
    });
    const x = await sendUpstream(ctx(), svc(), call, { limit: LIMIT });
    expect(x).toMatchObject({ withheld: true, status: 502, code: EXCHANGE_CODE.responseUnmaskable, reply: null });
    expect(x.body).toContain("took too long");
    expect(x.body).not.toContain("ada@acme.com");
    expect(budget.charge).toHaveBeenCalledWith("root-org-1", 15_000);
  });

  test("a reply too large to pass on is logged as an error, and still counted as brokered", async () => {
    vi.mocked(openSafeHttpsStream).mockResolvedValue(upstreamReply(REPLY));
    const record = vi.fn<(entry: { row: unknown }) => void>();
    const logged = ctx();
    Object.assign(logged.auth.resolved.sessionLogs, { enabled: true });
    Object.assign(logged.deps.sessionLogs, { record });
    const credential = { type: "bearer", headerName: "Authorization", headerPrefix: "Bearer", value: "tok" };
    const x = await sendUpstream(
      logged,
      svc({ credential, responseMasking: null } as unknown as Partial<TResolvedService>),
      call,
      { limit: 10 }
    );
    expect(x).toMatchObject({ status: 200, replyError: "reply too large" });
    expect(countsAsBrokered(x)).toBe(true);
    expect(record.mock.calls[0][0].row).toMatchObject({ decision: "error", status: 502 });
    expect(logged.log.upstreamRefused).toBe(1);
  });

  test("answers busy before calling the server when the pool has no room for the org", async () => {
    maskPool.hasRoom.mockReturnValue(false);
    const x = await sendUpstream(ctx(), svc(), call, { limit: LIMIT });
    expect(x).toMatchObject({ status: 503, code: EXCHANGE_CODE.busy });
    expect(maskPool.hasRoom).toHaveBeenCalledWith("root-org-1");
    expect(openSafeHttpsStream).not.toHaveBeenCalled();
  });

  test("a service that masks nothing never touches the pool", async () => {
    vi.mocked(openSafeHttpsStream).mockResolvedValue(upstreamReply(REPLY));
    const x = await sendUpstream(ctx(), svc({ responseMasking: null }), call, { limit: LIMIT });
    expect(x.reply?.get("result")).toBe(`{"owner":"ada@acme.com"}`);
    expect(maskPool.hasRoom).not.toHaveBeenCalled();
    expect(maskPool.mask).not.toHaveBeenCalled();
  });

  test("a hook's host is rate limited under one name however its URL writes it", async () => {
    destination.mockResolvedValue(false);
    const hook = (url: string) => ({ id: "hook-1", url, secret: "s" }) as unknown as TResolvedService["hook"];
    for (const url of ["https://Hook.Example.com./check", "https://hook.example.com/check"]) {
      // eslint-disable-next-line no-await-in-loop
      const x = await sendUpstream(ctx(), svc({ hook: hook(url) }), call, { limit: LIMIT });
      expect(x.code).toBe(EXCHANGE_CODE.hookFailed);
    }
    expect(destination.mock.calls).toEqual([
      ["root-org-1", "hook.example.com"],
      ["root-org-1", "hook.example.com"]
    ]);
    destination.mockResolvedValue(true);
  });

  test("the token hash sent with a refresh is the auth cache's", async () => {
    const rejected = Object.assign(upstreamReply("", "application/json", 401), { headers: {} });
    vi.mocked(openSafeHttpsStream).mockResolvedValue(rejected as unknown as http.IncomingMessage);
    refreshCredential.mockRejectedValue(new Error("refresh failed"));
    const credential = {
      type: "bearer",
      headerName: "Authorization",
      headerPrefix: "Bearer",
      value: "tok",
      source: "oauth"
    };
    await sendUpstream(ctx(), svc({ credential } as unknown as Partial<TResolvedService>), call, { limit: LIMIT });
    expect(refreshCredential).toHaveBeenCalledWith(
      expect.objectContaining({ rejectedTokenHash: hashManagedMcpToken("tok") })
    );
  });

  test("a server that rejects the refreshed token too is not refreshed for again on the next call", async () => {
    const rejected = () => Object.assign(upstreamReply("", "application/json", 401), { headers: {} });
    vi.mocked(openSafeHttpsStream).mockImplementation(async () => rejected() as unknown as http.IncomingMessage);
    const oauth = (value: string) => ({
      type: "bearer",
      headerName: "Authorization",
      headerPrefix: "Bearer",
      value,
      source: "oauth"
    });
    let rotations = 0;
    refreshCredential.mockImplementation(async () => {
      rotations += 1;
      return { credential: oauth(`tok-${rotations}`), status: "connected" };
    });
    const service = svc({ credential: oauth("tok-0") } as unknown as Partial<TResolvedService>);
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const x = await sendUpstream(ctx(), service, call, { limit: LIMIT });
      expect(x.status).toBe(502);
    }
    expect(refreshCredential).toHaveBeenCalledTimes(1);
    expect(rejectedRefreshMemo.remember).toHaveBeenCalledWith(service.id, hashManagedMcpToken("tok-1"));
  });
});
