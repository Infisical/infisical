import { crypto } from "@app/lib/crypto/cryptography";

import { TClaimedMcpSessionLogBatch } from "./mcp-session-log-store";

// One session log record as the CLI writes it (session_log_spool.go `sessionLogRecord`), minus `seq`, which the worker
// numbers when it seals a chunk, and `proxyId`, which is the managed gateway's id given beside it. Keys are written in
// the CLI's order, so a chunk reads the same whichever gateway sealed it.
export type TManagedSessionLogRow = {
  ts: string;
  method: string;
  host: string;
  port: string;
  path: string;
  status: number;
  decision: string;
  service: string | null;
  accessBundle: string | null;
  serviceType: string | null;
  mcp?: { calls: { method: string; tool?: string }[]; parsed: boolean; truncated?: boolean };
  // One database statement (native_logger.go `nativeDetail`): what was run, a short summary of what came back, or why
  // the gateway refused it. Never row data.
  native?: { statement?: string; result?: string; note?: string; truncated?: boolean };
  hook?: { decision: string; reason?: string; cause?: string; durationMs: number; deliveryId?: string };
  withheld?: boolean;
  via?: string;
  client?: { id: string; name: string; host: string | null; key: string | null };
};

const IV_BYTES = 12;
const AAD_VERSION = "v1";

const DECISIONS = ["brokered", "passthrough", "blocked"] as const;

// Returns the stored JSON (without ts, which travels as the entry's time) and that time, or null for a ts that isn't
// a date.
export const serializeManagedSessionLogRow = (proxyId: string, row: TManagedSessionLogRow) => {
  const tsMs = Date.parse(row.ts);
  if (!Number.isFinite(tsMs)) return null;
  const rowJson = JSON.stringify({
    proxyId,
    method: row.method,
    host: row.host,
    port: row.port,
    path: row.path,
    status: row.status,
    decision: row.decision,
    service: row.service,
    accessBundle: row.accessBundle,
    serviceType: row.serviceType,
    mcp: row.mcp,
    native: row.native
      ? {
          statement: row.native.statement || undefined,
          result: row.native.result || undefined,
          note: row.native.note || undefined,
          truncated: row.native.truncated || undefined
        }
      : undefined,
    hook: row.hook,
    withheld: row.withheld || undefined,
    via: row.via || undefined,
    client: row.client
  });
  return { rowJson, tsMs };
};

// The chunk's records in buffer order, numbered from the batch's first seq, with ts first and seq second as the CLI
// writes them.
export const buildMcpSessionLogChunk = ({ firstSeq, rows }: Pick<TClaimedMcpSessionLogBatch, "firstSeq" | "rows">) => {
  const decisionCounts = { brokered: 0, passthrough: 0, blocked: 0, error: 0 };
  let latestMs = -Infinity;
  const records = rows.map(({ r, t }, index) => {
    latestMs = Math.max(latestMs, t);
    const head = `{"ts":${JSON.stringify(new Date(t).toISOString())},"seq":${firstSeq + index}`;
    const rest = r.slice(1);
    let decision: unknown;
    try {
      decision = (JSON.parse(r) as { decision?: unknown }).decision;
    } catch {
      decision = undefined;
    }
    const known = DECISIONS.find((name) => name === decision);
    // Counted somewhere so the four always add up to the record count, as the CLI does.
    decisionCounts[known ?? "error"] += 1;
    return rest === "}" ? `${head}}` : `${head},${rest}`;
  });
  return {
    plaintext: Buffer.from(`[${records.join(",")}]`, "utf8"),
    recordCount: rows.length,
    decisionCounts,
    endedAt: new Date(latestMs)
  };
};

// The part of a UUIDv7 after its 48-bit time: version 7, 12 random bits, the RFC 4122 variant, 62 random bits. The
// buffer script puts the newest record's time in front, so a retried batch keeps the id it was claimed with.
export const newChunkIdTail = () => {
  const hex = crypto.randomBytes(10).toString("hex");
  const variant = "89ab"[parseInt(hex[3], 16) % 4];
  return `7${hex.slice(0, 3)}-${variant}${hex.slice(4, 7)}-${hex.slice(7, 19)}`;
};

// Must byte-match the CLI's buildSessionLogAAD and the browser's sessionLogDecrypt.ts.
export const buildSessionLogAad = (sessionId: string, chunkId: string) =>
  crypto.nativeCrypto.createHash("sha256").update(`${sessionId}|${chunkId}|${AAD_VERSION}`).digest();

// IV ‖ ciphertext ‖ tag, as the CLI seals it: the object carries its own IV.
export const sealSessionLogChunk = ({
  key,
  plaintext,
  aad,
  iv = crypto.randomBytes(IV_BYTES)
}: {
  key: Buffer;
  plaintext: Buffer;
  aad: Buffer;
  iv?: Buffer;
}) => {
  const cipher = crypto.nativeCrypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  return Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
};

// S3 checks the padded base64 form.
export const sha256Base64 = (body: Buffer) => crypto.nativeCrypto.createHash("sha256").update(body).digest("base64");
