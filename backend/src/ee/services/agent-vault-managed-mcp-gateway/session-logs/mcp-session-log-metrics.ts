import { resolveCoreMeter } from "@app/lib/telemetry/metrics";

export enum McpSessionLogDropReason {
  PodBusy = "pod-busy",
  TooLarge = "too-large",
  InvalidRow = "invalid-row",
  SessionCap = "session-cap",
  OrgCap = "org-cap",
  GlobalCap = "global-cap",
  RedisError = "redis-error",
  Expired = "expired",
  SessionIneligible = "session-ineligible",
  KeyUnavailable = "key-unavailable",
  DailyCap = "daily-cap",
  StorageRejected = "storage-rejected"
}

export enum McpSessionLogChunkOutcome {
  Stored = "stored",
  AlreadyStored = "already-stored",
  StorageRetry = "storage-retry"
}

// Created on first use, after the MeterProvider is installed, and never allowed to throw into the path it observes.
const lazy = <T>(create: () => T) => {
  let instrument: T | undefined;
  return (record: (value: T) => void) => {
    try {
      if (!instrument) instrument = create();
      record(instrument);
    } catch {
      // metrics must never break the path they observe
    }
  };
};

const rowsDropped = lazy(() =>
  resolveCoreMeter().createCounter("infisical.agent_vault.managed_mcp.session_log.rows.dropped.count", {
    description: "Managed MCP gateway session log rows dropped before upload, by reason (outcome)",
    unit: "{row}"
  })
);

const chunks = lazy(() =>
  resolveCoreMeter().createCounter("infisical.agent_vault.managed_mcp.session_log.chunk.count", {
    description: "Managed MCP gateway session log chunk uploads, by outcome",
    unit: "{chunk}"
  })
);

const bufferBytes = lazy(() =>
  resolveCoreMeter().createHistogram("infisical.agent_vault.managed_mcp.session_log.buffer.bytes", {
    description: "Bytes the managed MCP gateway's session log buffer held at each sweep",
    unit: "By"
  })
);

const oldestRowAge = lazy(() =>
  resolveCoreMeter().createHistogram("infisical.agent_vault.managed_mcp.session_log.oldest_row.age", {
    description: "Age of the oldest row the managed MCP gateway's session log buffer had not uploaded, at each sweep",
    unit: "s"
  })
);

export const recordMcpSessionLogRowsDropped = (reason: McpSessionLogDropReason, rows = 1) => {
  if (rows > 0) rowsDropped((counter) => counter.add(rows, { outcome: reason }));
};

export const recordMcpSessionLogChunk = (outcome: McpSessionLogChunkOutcome) =>
  chunks((counter) => counter.add(1, { outcome }));

export const recordMcpSessionLogBufferBytes = (bytes: number) => bufferBytes((histogram) => histogram.record(bytes));

export const recordMcpSessionLogOldestRowAge = (ageMs: number) =>
  oldestRowAge((histogram) => histogram.record(Math.max(0, ageMs) / 1000));
