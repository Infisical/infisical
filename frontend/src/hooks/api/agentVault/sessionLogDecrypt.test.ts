import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";

import {
  createSessionLogChunkCache,
  decryptSessionLogPage,
  doesGapFillLeaveAHole,
  isLiveGapPossible,
  mergeSessionLogPages,
  parseSessionLogRecords,
  recordsMatchChunk,
  sessionLogChunkKey
} from "./sessionLogDecrypt";
import { TAgentVaultSessionLogPage, TAgentVaultSessionLogRecord } from "./types";

const record = {
  ts: "2026-09-23T10:00:00.000Z",
  seq: 0,
  proxyId: "proxy-1",
  method: "GET",
  host: "api.github.com",
  port: "443",
  path: "/",
  status: 200,
  decision: "passthrough",
  service: null,
  accessBundle: null
};

describe("parseSessionLogRecords", () => {
  it("accepts records in the shape the proxy writes", () => {
    assert.deepEqual(parseSessionLogRecords([record]), [record]);
  });

  it("refuses a record whose host is not a string, which search would throw on", () => {
    assert.equal(parseSessionLogRecords([record, { ...record, host: 42 }]), null);
  });

  it("refuses a record whose timestamp is not a date, which the table would throw on", () => {
    assert.equal(parseSessionLogRecords([{ ...record, ts: "nope" }]), null);
  });

  it("refuses anything that is not an array of records", () => {
    assert.equal(parseSessionLogRecords({ records: [record] }), null);
  });

  it("keeps how an app's request arrived and which app made it", () => {
    const appRecord = {
      ...record,
      via: "mcp-gateway",
      client: { id: "https://claude.ai/client", name: "Claude", host: "claude.ai", key: "claude" }
    };
    assert.deepEqual(parseSessionLogRecords([appRecord]), [appRecord]);
  });

  it("drops a malformed app detail without dropping the record", () => {
    const parsed = parseSessionLogRecords([{ ...record, client: { name: 42 } }]);
    assert.equal(parsed?.length, 1);
    assert.equal(parsed?.[0].client, undefined);
    assert.equal(parsed?.[0].host, record.host);
  });

  it("keeps the service type and MCP calls of an MCP record", () => {
    const mcpRecord = {
      ...record,
      method: "POST",
      decision: "brokered",
      service: "linear",
      serviceType: "mcp",
      mcp: { calls: [{ method: "tools/call", tool: "create_issue" }], parsed: true }
    };
    assert.deepEqual(parseSessionLogRecords([mcpRecord]), [mcpRecord]);
  });

  it("keeps the flag on a batch the proxy cut short", () => {
    const [parsed] = parseSessionLogRecords([
      {
        ...record,
        serviceType: "mcp",
        mcp: { calls: [{ method: "ping" }], parsed: true, truncated: true }
      }
    ])!;
    assert.equal(parsed.mcp?.truncated, true);
  });

  it("drops a malformed MCP detail rather than the whole chunk", () => {
    const [parsed] = parseSessionLogRecords([
      { ...record, serviceType: "mcp", mcp: { calls: "tools/call" } }
    ])!;
    assert.equal(parsed.serviceType, "mcp");
    assert.equal(parsed.mcp, undefined);
  });

  it("keeps the hook's part in a refused request", () => {
    const hookRecord = {
      ...record,
      status: 403,
      decision: "blocked",
      hook: { decision: "deny", reason: "over budget" }
    };
    assert.deepEqual(parseSessionLogRecords([hookRecord]), [hookRecord]);
  });

  it("keeps what the proxy read from an LLM provider's response", () => {
    const llmRecord = {
      ...record,
      method: "POST",
      host: "api.anthropic.com",
      path: "/v1/messages",
      llm: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        streamed: true,
        calls: [
          {
            model: "claude-opus-5-5",
            inputTokens: 1800,
            outputTokens: 950,
            cacheReadInputTokens: 64000,
            cacheWrite5mInputTokens: 2400,
            cacheWrite1hInputTokens: 0,
            cacheWrite30mInputTokens: 0,
            cacheWrite12hInputTokens: 0,
            webSearchRequests: 0,
            speed: "fast"
          }
        ]
      }
    };
    assert.deepEqual(parseSessionLogRecords([llmRecord]), [llmRecord]);
  });

  it("reads OpenAI's cache lifetimes as zero from a CLI that doesn't write them", () => {
    const [parsed] = parseSessionLogRecords([
      {
        ...record,
        llm: {
          provider: "anthropic",
          streamed: false,
          calls: [
            {
              model: "claude-sonnet-5-5",
              inputTokens: 1,
              outputTokens: 2,
              cacheReadInputTokens: 0,
              cacheWrite5mInputTokens: 0,
              cacheWrite1hInputTokens: 0,
              webSearchRequests: 0
            }
          ]
        }
      }
    ])!;
    assert.equal(parsed.llm?.calls?.[0].cacheWrite30mInputTokens, 0);
    assert.equal(parsed.llm?.calls?.[0].cacheWrite12hInputTokens, 0);
  });

  it("keeps an LLM request whose usage the proxy couldn't read", () => {
    const [parsed] = parseSessionLogRecords([
      {
        ...record,
        llm: { provider: "openai", streamed: true, unknownReason: "stream_without_usage" }
      }
    ])!;
    assert.equal(parsed.llm?.unknownReason, "stream_without_usage");
  });

  it("drops a malformed LLM detail rather than the whole chunk", () => {
    const [parsed] = parseSessionLogRecords([
      { ...record, llm: { provider: "anthropic", streamed: true, calls: [{ model: "x" }] } }
    ])!;
    assert.equal(parsed.llm, undefined);
    assert.equal(parsed.host, "api.github.com");
  });

  it("drops a malformed hook outcome rather than the whole chunk", () => {
    const [parsed] = parseSessionLogRecords([{ ...record, status: 403, hook: "nope" }])!;
    assert.equal(parsed.hook, undefined);
    assert.equal(parsed.status, 403);
    assert.equal(parsed.host, "api.github.com");
  });

  it("keeps that a reply was withheld, and drops a malformed flag rather than the whole chunk", () => {
    const withheld = { ...record, status: 502, decision: "blocked", withheld: true };
    assert.deepEqual(parseSessionLogRecords([withheld]), [withheld]);
    const [parsed] = parseSessionLogRecords([{ ...record, withheld: "yes" }])!;
    assert.equal(parsed.withheld, undefined);
    assert.equal(parsed.host, "api.github.com");
  });
});

describe("recordsMatchChunk", () => {
  const records = parseSessionLogRecords([record, { ...record, seq: 7 }])!;

  it("accepts records from the proxy the chunk is named for", () => {
    assert.equal(recordsMatchChunk(records, { proxyId: "proxy-1" }), true);
  });

  it("refuses a record that claims another proxy", () => {
    assert.equal(
      recordsMatchChunk([records[0], { ...records[1], proxyId: "proxy-2" }], {
        proxyId: "proxy-1"
      }),
      false
    );
  });
});

describe("decryptSessionLogPage", () => {
  const chunkId = "01a0a9c5-231d-7abc-8def-0123456789ab";
  const page: TAgentVaultSessionLogPage = {
    sessionLogs: {
      enabled: true,
      disabledReason: null,
      storageType: null,
      isRecordable: true,
      sessionKey: btoa("\0".repeat(32))
    },
    chunks: [
      {
        chunkId,
        proxyId: "proxy-1",
        ciphertextBytes: 64,
        presignedGetUrl: "https://bucket.example/chunk"
      }
    ]
  };
  const key = sessionLogChunkKey(page.chunks[0]);

  // Laid out like the object Go's TestSealMatchesTheBrowserVector seals (the IV, then the ciphertext and tag), but
  // with an MCP record the Go vector doesn't have yet, so it isn't byte-for-byte the CLI's output.
  const sealed = Uint8Array.from(
    atob(
      "qrvM3e7/ABEiM0RVPLRwxBbgu+W68Br1N9gY1oUy8wjJxQClAtBh0NfJS1UcWOCPn3laS615sIqwFONhPIPNWRI3CA+a5tUJ7aoim0sQkE4d9gzou2mc/AWiCdToVBJPtdumA9jIzh3yAI81YPwcoDXEVnq2+7ooNNJShGdLX95itbrna/t4nFKRKSSgNzbH23eMtSMcSo72puk/2iwh4sVbTKzC2kwvbf1U6Mgd21zkIq2jDKKwhcT6mTfjPivW4FzmmkspQVMoWwANRX+QVyXzrMipZfoq5N/UcUI6/VTBSsIZvF08UTnPeIW+yM1I5hHColwnfZxQ749XdRSAGhFTIDZG4lkYWxDX+Nw+CUFLdEVwfS/W3qlckKhvB9kyNebTACDUjP8tKYDzi23/ps2hEVcDroDq1EvaoBVV9GPqSbOHiIWDQPpWJ/UJG7anF0NIYtFusQI+WW7KbaPlvoSMs7sALLQLLtM2UjlPalynrTcnH+BREzDa3WqOfHlvTdKfUzsTGp7PmtxOGbE5rHzM5ll+kWvixiwSnGPjBJMy7WeEWCPdnnpTIf1NM4mwikgPH3YPsUCLOauO/GcOoAKaMYxeisSZ6C9V/2ifRbLGOFTaPMmwHEzpeHtQiR8wqd2TKpR7PEBSiSTYpaDJKrzJQgr91cpoPgFakuDptDRaJ4eAcxulJ/ICFC8IkH5cRF2hiDJwdFgy17wdNpFGek87ZB+ZXG8IbS/ONkM8KJrszUHvY9PamV46"
    ),
    (char) => char.charCodeAt(0)
  );
  const vectorPage: TAgentVaultSessionLogPage = {
    sessionLogs: {
      enabled: true,
      disabledReason: null,
      storageType: null,
      isRecordable: true,
      sessionKey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
    },
    chunks: [{ ...page.chunks[0], ciphertextBytes: sealed.length }]
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const openTwice = async (download: () => Promise<Response>) => {
    const fetchMock = vi.fn(download);
    vi.stubGlobal("fetch", fetchMock);
    const cache = createSessionLogChunkCache("session-1");
    const first = await decryptSessionLogPage(page, cache);
    await decryptSessionLogPage(page, cache);
    return { reason: first.decrypted[key].gap?.reason, downloads: fetchMock.mock.calls.length };
  };

  it("tells an object the bucket no longer has apart from a blocked request, and tries it again", async () => {
    assert.deepEqual(await openTwice(async () => new Response(null, { status: 404 })), {
      reason: "missing",
      downloads: 2
    });
  });

  it("reports a download the bucket refused, and tries it again", async () => {
    assert.deepEqual(await openTwice(async () => new Response(null, { status: 403 })), {
      reason: "refused",
      downloads: 2
    });
  });

  it("keeps a request the browser could not make as a failed download, and tries it again", async () => {
    assert.deepEqual(
      await openTwice(async () => {
        throw new TypeError("Failed to fetch");
      }),
      { reason: "fetch", downloads: 2 }
    );
  });

  it("reports an object that won't decrypt, and doesn't download it again", async () => {
    assert.deepEqual(await openTwice(async () => new Response(new Uint8Array(64))), {
      reason: "gcm",
      downloads: 1
    });
  });

  it("stops reading an object bigger than the chunk it was listed as, without waiting for the rest", async () => {
    let isCancelled = false;
    const endless = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(40));
          controller.enqueue(new Uint8Array(40));
        },
        cancel() {
          isCancelled = true;
        }
      });
    assert.deepEqual(await openTwice(async () => new Response(endless())), {
      reason: "size",
      downloads: 1
    });
    assert.equal(isCancelled, true);
  });

  it("stops reading an oversized object even where the browser reports a generic failure", async () => {
    // Chromium rejects the read with its own TypeError instead of the error the stream was aborted with.
    class ChromiumResponse extends Response {
      async arrayBuffer() {
        try {
          return await super.arrayBuffer();
        } catch {
          throw new TypeError("Failed to fetch");
        }
      }
    }
    vi.stubGlobal("Response", ChromiumResponse);
    const endless = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(40));
          controller.enqueue(new Uint8Array(40));
        }
      });
    assert.deepEqual(await openTwice(async () => new ChromiumResponse(endless())), {
      reason: "size",
      downloads: 1
    });
  });

  it("never downloads an object too big to be a chunk", async () => {
    const huge: TAgentVaultSessionLogPage = {
      ...page,
      chunks: [{ ...page.chunks[0], ciphertextBytes: 9 * 1024 * 1024 }]
    };
    const fetchMock = vi.fn(async () => new Response(null));
    vi.stubGlobal("fetch", fetchMock);
    const result = await decryptSessionLogPage(huge, createSessionLogChunkCache("session-1"));
    assert.equal(result.decrypted[key].gap?.reason, "size");
    assert.equal(fetchMock.mock.calls.length, 0);
  });

  it("dates a missing chunk from when the live tail first handed it over, and only then", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 }))
    );
    const cache = createSessionLogChunkCache("session-1");
    const listed = await decryptSessionLogPage(page, cache);
    assert.equal(listed.decrypted[key].gap?.firstSeenAt, null);

    const tailed = await decryptSessionLogPage(page, cache, undefined, { isTail: true });
    const firstSeenAt = tailed.decrypted[key].gap?.firstSeenAt;
    assert.equal(typeof firstSeenAt, "number");

    const retried = await decryptSessionLogPage(page, cache, undefined, { isTail: true });
    assert.equal(retried.decrypted[key].gap?.firstSeenAt, firstSeenAt);
  });

  it("opens a chunk from a page that carries no key, with the key an earlier page did", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 }))
    );
    const cache = createSessionLogChunkCache("sess-1");
    await decryptSessionLogPage(vectorPage, cache);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(sealed))
    );
    const keyless = await decryptSessionLogPage(
      { ...vectorPage, sessionLogs: { ...vectorPage.sessionLogs, sessionKey: null } },
      cache
    );
    assert.equal(keyless.decrypted[key].gap, null);
    assert.equal(keyless.decrypted[key].records[0].path, "/zen");
  });

  it("opens a chunk sealed with the pinned vector", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(sealed))
    );
    const result = await decryptSessionLogPage(vectorPage, createSessionLogChunkCache("sess-1"));

    assert.equal(result.decrypted[key].gap, null);
    assert.equal(result.decrypted[key].records[0].path, "/zen");
    assert.equal(result.decrypted[key].records[0].serviceType, "http");
    assert.equal(result.decrypted[key].records[1].serviceType, "mcp");
    assert.deepEqual(result.decrypted[key].records[1].mcp, {
      calls: [{ method: "tools/call", tool: "list_issues" }],
      parsed: true
    });
  });

  it("refuses a chunk whose records name a different proxy than its file", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(sealed))
    );
    const otherProxy = { ...vectorPage.chunks[0], proxyId: "proxy-2" };
    const result = await decryptSessionLogPage(
      { ...vectorPage, chunks: [otherProxy] },
      createSessionLogChunkCache("sess-1")
    );
    assert.equal(result.decrypted[sessionLogChunkKey(otherProxy)].gap?.reason, "mismatch");
  });

  it("keeps two proxies' chunks apart when they share a chunk id", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const second = {
      ...page.chunks[0],
      proxyId: "proxy-2",
      presignedGetUrl: "https://bucket.example/other"
    };
    const result = await decryptSessionLogPage(
      { ...page, chunks: [page.chunks[0], second] },
      createSessionLogChunkCache("session-1")
    );
    assert.deepEqual(
      Object.keys(result.decrypted).sort(),
      [key, sessionLogChunkKey(second)].sort()
    );
    assert.equal(fetchMock.mock.calls.length, 2);
  });
});

describe("mergeSessionLogPages", () => {
  const chunk = (proxyId: string) => ({
    chunkId: "01a0a9c5-231d-7abc-8def-0123456789ab",
    proxyId,
    ciphertextBytes: 64,
    presignedGetUrl: `https://bucket.example/${proxyId}`
  });
  const decryptedPage = (proxyId: string, path: string) => ({
    sessionLogs: {
      enabled: true,
      disabledReason: null,
      storageType: null,
      isRecordable: true,
      sessionKey: null
    },
    chunks: [chunk(proxyId)],
    decrypted: {
      [sessionLogChunkKey(chunk(proxyId))]: {
        records: [{ ...record, proxyId, path } as TAgentVaultSessionLogRecord],
        gap: null,
        arrivedAt: null
      }
    }
  });

  it("returns the new page when there is nothing before it", () => {
    const page = decryptedPage("proxy-1", "/a");
    assert.equal(mergeSessionLogPages(undefined, page), page);
  });

  it("keeps another proxy's chunk with the same id, and lets a re-read chunk replace its earlier copy", () => {
    const merged = mergeSessionLogPages(
      mergeSessionLogPages(decryptedPage("proxy-1", "/old"), decryptedPage("proxy-2", "/b")),
      decryptedPage("proxy-1", "/new")
    );
    assert.deepEqual(
      merged.chunks.map((entry) => entry.proxyId),
      ["proxy-2", "proxy-1"]
    );
    assert.equal(merged.decrypted[sessionLogChunkKey(chunk("proxy-1"))].records[0].path, "/new");
    assert.equal(merged.decrypted[sessionLogChunkKey(chunk("proxy-2"))].records[0].path, "/b");
  });
});

describe("isLiveGapPossible", () => {
  const now = 1_000_000;
  it.each([
    { why: "the first poll", lastPolledAt: undefined, newChunkCount: 10, expected: false },
    {
      why: "a poll 99 seconds after the last",
      lastPolledAt: now - 99_000,
      newChunkCount: 0,
      expected: false
    },
    {
      why: "a poll 101 seconds after the last",
      lastPolledAt: now - 101_000,
      newChunkCount: 0,
      expected: true
    },
    {
      why: "a poll with 9 new chunks",
      lastPolledAt: now - 15_000,
      newChunkCount: 9,
      expected: false
    },
    {
      why: "a poll that returns a full feed",
      lastPolledAt: now - 15_000,
      newChunkCount: 10,
      expected: true
    }
  ])("reads $why as a possible gap: $expected", ({ lastPolledAt, newChunkCount, expected }) => {
    assert.equal(isLiveGapPossible({ lastPolledAt, now, newChunkCount }), expected);
  });
});

describe("doesGapFillLeaveAHole", () => {
  const chunk = (chunkId: string) => ({
    chunkId,
    proxyId: "proxy-1",
    ciphertextBytes: 100,
    presignedGetUrl: "https://bucket/x"
  });
  const shown = new Set(["proxy-1/c3"]);

  it.each([
    {
      why: "the page reaches a row already shown",
      chunks: ["c1", "c2", "c3"],
      nextCursor: "more",
      expected: false
    },
    {
      why: "the page ends before the rows shown",
      chunks: ["c1", "c2"],
      nextCursor: "more",
      expected: true
    },
    {
      why: "the page is the whole session",
      chunks: ["c1", "c2"],
      nextCursor: null,
      expected: false
    }
  ])("reads $why as a hole: $expected", ({ chunks, nextCursor, expected }) => {
    assert.equal(doesGapFillLeaveAHole({ chunks: chunks.map(chunk), nextCursor }, shown), expected);
  });
});
