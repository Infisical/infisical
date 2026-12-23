import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";

import {
  MCP_SESSION_LOG_CHUNK_MAX_PLAINTEXT_BYTES,
  MCP_SESSION_LOG_CHUNK_MAX_ROWS,
  MCP_SESSION_LOG_CHUNK_MAX_SPAN_MS,
  MCP_SESSION_LOG_COUNTER_TTL_SECONDS,
  MCP_SESSION_LOG_FLUSH_TRIGGER_BYTES,
  MCP_SESSION_LOG_FLUSH_TRIGGER_ROWS,
  MCP_SESSION_LOG_GLOBAL_CAP_BYTES,
  MCP_SESSION_LOG_IDLE_TTL_SECONDS,
  MCP_SESSION_LOG_MAX_ROW_AGE_MS,
  MCP_SESSION_LOG_ORG_CAP_BYTES,
  MCP_SESSION_LOG_SESSION_CAP_BYTES
} from "./mcp-session-log-constants";
import {
  ADMIT_SCRIPT,
  CLAIM_BATCH_SCRIPT,
  COMMIT_SCRIPT,
  DROP_SCRIPT,
  OLDEST_ROW_SCRIPT
} from "./mcp-session-log-scripts";

export type TMcpSessionLogTarget = { sessionId: string; orgId: string; proxyId: string };

export type TMcpSessionLogCap = "session" | "org" | "global";

export type TClaimedMcpSessionLogBatch = {
  chunkId: string;
  firstSeq: number;
  more: boolean;
  rows: { r: string; t: number }[];
};

// Session, org and proxy ids are UUIDs, so ":" never appears inside one.
export const toIndexMember = ({ sessionId, orgId, proxyId }: TMcpSessionLogTarget) =>
  `${sessionId}:${orgId}:${proxyId}`;

export const fromIndexMember = (member: string): TMcpSessionLogTarget | null => {
  const [sessionId, orgId, proxyId, ...rest] = member.split(":");
  if (!sessionId || !orgId || !proxyId || rest.length) return null;
  return { sessionId, orgId, proxyId };
};

const keysFor = ({ sessionId, orgId }: TMcpSessionLogTarget) => [
  KeyStorePrefixes.AgentVaultManagedMcpLogRows(sessionId),
  KeyStorePrefixes.AgentVaultManagedMcpLogMeta(sessionId),
  KeyStorePrefixes.AgentVaultManagedMcpLogSessionBytes(sessionId),
  KeyStorePrefixes.AgentVaultManagedMcpLogOrgBytes(orgId),
  KeyStorePrefixes.AgentVaultManagedMcpLogGlobalBytes,
  KeyStorePrefixes.AgentVaultManagedMcpLogIndex
];

// The per-org cap keeps one tenant from filling a buffer others share. An instance that doesn't enforce tenant limits
// passes the global cap as orgCapBytes.
export const mcpSessionLogStore = (
  keyStore: Pick<TKeyStoreFactory, "evalScript">,
  { orgCapBytes = MCP_SESSION_LOG_ORG_CAP_BYTES }: { orgCapBytes?: number } = {}
) => {
  // `expired` counts the session's rows older than an hour that were deleted to make room, whatever the outcome.
  const admit = async (
    target: TMcpSessionLogTarget,
    { rowJson, tsMs }: { rowJson: string; tsMs: number }
  ): Promise<
    ({ admitted: true; flushNow: boolean } | { admitted: false; cap: TMcpSessionLogCap }) & { expired: number }
  > => {
    const [admitted, detail, expiredRows] = (await keyStore.evalScript(ADMIT_SCRIPT, keysFor(target), [
      rowJson,
      tsMs,
      MCP_SESSION_LOG_SESSION_CAP_BYTES,
      orgCapBytes,
      MCP_SESSION_LOG_GLOBAL_CAP_BYTES,
      toIndexMember(target),
      MCP_SESSION_LOG_IDLE_TTL_SECONDS,
      MCP_SESSION_LOG_COUNTER_TTL_SECONDS,
      MCP_SESSION_LOG_FLUSH_TRIGGER_ROWS,
      MCP_SESSION_LOG_FLUSH_TRIGGER_BYTES,
      Date.now() - MCP_SESSION_LOG_MAX_ROW_AGE_MS
    ])) as [number, number | TMcpSessionLogCap, number | undefined];
    const expired = Number(expiredRows ?? 0);
    if (admitted !== 1) return { admitted: false, cap: detail as TMcpSessionLogCap, expired };
    return { admitted: true, flushNow: detail === 1, expired };
  };

  const claimBatch = async (target: TMcpSessionLogTarget, chunkIdTail: string) => {
    const reply = (await keyStore.evalScript(CLAIM_BATCH_SCRIPT, keysFor(target), [
      MCP_SESSION_LOG_CHUNK_MAX_ROWS,
      MCP_SESSION_LOG_CHUNK_MAX_PLAINTEXT_BYTES,
      MCP_SESSION_LOG_CHUNK_MAX_SPAN_MS,
      chunkIdTail,
      MCP_SESSION_LOG_IDLE_TTL_SECONDS
    ])) as (string | number)[];
    if (!reply.length) return null;
    const [chunkId, firstSeq, more, ...flat] = reply;
    const rows: TClaimedMcpSessionLogBatch["rows"] = [];
    for (let i = 0; i < flat.length; i += 2) rows.push({ r: String(flat[i]), t: Number(flat[i + 1]) });
    return {
      chunkId: String(chunkId),
      firstSeq: Number(firstSeq),
      more: Number(more) === 1,
      rows
    } satisfies TClaimedMcpSessionLogBatch;
  };

  const commit = async (target: TMcpSessionLogTarget, chunkId: string) =>
    Number(
      await keyStore.evalScript(COMMIT_SCRIPT, keysFor(target), [
        chunkId,
        toIndexMember(target),
        MCP_SESSION_LOG_IDLE_TTL_SECONDS
      ])
    ) === 1;

  // Without a cutoff, every buffered row of the session.
  const drop = async (target: TMcpSessionLogTarget, arrivedBeforeMs = 0) =>
    Number(
      await keyStore.evalScript(DROP_SCRIPT, keysFor(target), [
        toIndexMember(target),
        arrivedBeforeMs,
        MCP_SESSION_LOG_IDLE_TTL_SECONDS
      ])
    );

  const oldestRowArrivedAtMs = async () => {
    const score = await keyStore.evalScript(OLDEST_ROW_SCRIPT, [KeyStorePrefixes.AgentVaultManagedMcpLogIndex], []);
    return score === null || score === undefined ? null : Number(score);
  };

  return { admit, claimBatch, commit, drop, oldestRowArrivedAtMs };
};

export type TMcpSessionLogStore = ReturnType<typeof mcpSessionLogStore>;
