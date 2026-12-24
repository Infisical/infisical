import { createDecipheriv } from "node:crypto";

import { describe, expect, test } from "vitest";

import { chunkIdTimeMs } from "../../agent-vault-session-log/agent-vault-session-log-fns";
import {
  buildMcpSessionLogChunk,
  buildSessionLogAad,
  newChunkIdTail,
  sealSessionLogChunk,
  serializeManagedSessionLogRow,
  sha256Base64,
  TManagedSessionLogRow
} from "./mcp-session-log-chunk-fns";

// The CLI's pinned vector (session_log_crypto_test.go). The browser test (sessionLogDecrypt.test.ts) opens a blob
// sealed with the same key, IV and AAD, but its blob adds an MCP record, so it is not this one byte for byte.
const VECTOR = {
  keyHex: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  ivHex: "aabbccddeeff001122334455",
  aadHex: "38d8f3b86fbbd1061f9d2a8bd91e6c49c51b6231936a7ecfc21c56e129f37a1c",
  blobBase64:
    "qrvM3e7/ABEiM0RV" +
    "PLRwxBbgu+W68Br1N9gY1oUy8wjJxQClAtBh0NfJS1UcWOCPn3laS615sIqwFONhPIPNWRI3CA+a5tUJ7aoim0sQkE4d9gzou2mc/AWiCdToVBJPtdumA9jIzh3yAI81YPwcoDXEVnq2+7ooNNJShGdLX95itbrna/t4nFKRKSSgNzbH23eMtSMcSo72puk/2iwh4sVbTKzC2kwvbf1U6Mgd21zkIq2jDKKwhcT6mTfjPivW4FzmmkspQVMoWwANRX+QVyXzrMipZfoq5N/UcUI6/VTBSsIZvF08UTnPeIW+yM1I5hHCoi0WQT6QRe0bdx5+BvGuvJQB",
  sessionId: "sess-1",
  chunkId: "01a0a9c5-231d-7abc-8def-0123456789ab",
  proxyId: "proxy-1"
};

const vectorRow: TManagedSessionLogRow = {
  ts: "2026-09-16T10:31:04.221Z",
  method: "GET",
  host: "api.github.com",
  port: "443",
  path: "/zen",
  status: 200,
  decision: "brokered",
  service: "github",
  accessBundle: "code-review",
  serviceType: "http"
};

const stored = (row: TManagedSessionLogRow, proxyId = VECTOR.proxyId) => {
  const serialized = serializeManagedSessionLogRow(proxyId, row);
  if (!serialized) throw new Error("row did not serialize");
  return { r: serialized.rowJson, t: serialized.tsMs };
};

describe("sealing a managed MCP gateway chunk", () => {
  test("builds the CLI's AAD", () => {
    expect(buildSessionLogAad(VECTOR.sessionId, VECTOR.chunkId).toString("hex")).toBe(VECTOR.aadHex);
  });

  test("seals the CLI's vector byte for byte", () => {
    const { plaintext } = buildMcpSessionLogChunk({ firstSeq: 1, rows: [stored(vectorRow)] });
    const blob = sealSessionLogChunk({
      key: Buffer.from(VECTOR.keyHex, "hex"),
      plaintext,
      aad: buildSessionLogAad(VECTOR.sessionId, VECTOR.chunkId),
      iv: Buffer.from(VECTOR.ivHex, "hex")
    });
    expect(blob.toString("base64")).toBe(VECTOR.blobBase64);
  });

  test("opens under its session and chunk id with a random IV", () => {
    const key = Buffer.from(VECTOR.keyHex, "hex");
    const { plaintext } = buildMcpSessionLogChunk({ firstSeq: 0, rows: [stored(vectorRow)] });
    const aad = buildSessionLogAad(VECTOR.sessionId, VECTOR.chunkId);
    const blob = sealSessionLogChunk({ key, plaintext, aad });

    const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(blob.subarray(blob.length - 16));
    const opened = Buffer.concat([decipher.update(blob.subarray(12, blob.length - 16)), decipher.final()]);
    expect(opened.equals(plaintext)).toBe(true);
  });

  test("sends S3 the padded base64 digest", () => {
    expect(sha256Base64(Buffer.from("abc"))).toBe("ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=");
  });
});

describe("building a chunk's records", () => {
  test("numbers records from the batch's first seq, with ts and seq first", () => {
    const later = { ...vectorRow, ts: "2026-09-16T10:31:05.000Z", decision: "blocked" };
    const { plaintext, recordCount, endedAt } = buildMcpSessionLogChunk({
      firstSeq: 41,
      rows: [stored(vectorRow), stored(later)]
    });
    const records = JSON.parse(plaintext.toString("utf8")) as Record<string, unknown>[];
    expect(records.map((record) => record.seq)).toEqual([41, 42]);
    expect(Object.keys(records[0]).slice(0, 3)).toEqual(["ts", "seq", "proxyId"]);
    expect(records[1].ts).toBe("2026-09-16T10:31:05.000Z");
    expect(recordCount).toBe(2);
    expect(endedAt.toISOString()).toBe("2026-09-16T10:31:05.000Z");
  });

  test("dates the chunk by its newest record, not its last", () => {
    const earlier = { ...vectorRow, ts: "2026-09-16T10:30:00.000Z" };
    const { endedAt } = buildMcpSessionLogChunk({ firstSeq: 0, rows: [stored(vectorRow), stored(earlier)] });
    expect(endedAt.toISOString()).toBe(vectorRow.ts);
  });

  test("counts any decision it doesn't know as an error, so the four add up", () => {
    const rows = ["brokered", "passthrough", "blocked", "error", "discovery"].map((decision) =>
      stored({ ...vectorRow, decision })
    );
    expect(buildMcpSessionLogChunk({ firstSeq: 0, rows }).decisionCounts).toEqual({
      brokered: 1,
      passthrough: 1,
      blocked: 1,
      error: 2
    });
  });

  test("keeps the CLI's optional fields and leaves out empty ones", () => {
    const row: TManagedSessionLogRow = {
      ...vectorRow,
      serviceType: "mcp",
      mcp: { calls: [{ method: "tools/call", tool: "search" }], parsed: true },
      hook: { decision: "deny", reason: "nope", durationMs: 12 },
      withheld: false,
      via: "mcp-gateway",
      client: { id: "c", name: "Claude", host: null, key: null }
    };
    const { plaintext } = buildMcpSessionLogChunk({ firstSeq: 0, rows: [stored(row)] });
    const [record] = JSON.parse(plaintext.toString("utf8")) as Record<string, unknown>[];
    expect(Object.keys(record)).toEqual([
      "ts",
      "seq",
      "proxyId",
      "method",
      "host",
      "port",
      "path",
      "status",
      "decision",
      "service",
      "accessBundle",
      "serviceType",
      "mcp",
      "hook",
      "via",
      "client"
    ]);
  });

  test("refuses a row whose ts isn't a date", () => {
    expect(serializeManagedSessionLogRow("p", { ...vectorRow, ts: "yesterday" })).toBeNull();
  });
});

describe("chunk ids", () => {
  test("the tail makes a lowercase UUIDv7 with the RFC 4122 variant", () => {
    for (let i = 0; i < 50; i += 1) {
      const id = `01a0a9c5-231d-${newChunkIdTail()}`;
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(chunkIdTimeMs(id)).toBe(Date.parse(vectorRow.ts));
    }
  });
});
