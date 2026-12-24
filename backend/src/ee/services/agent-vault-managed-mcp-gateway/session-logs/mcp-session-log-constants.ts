// The managed MCP gateway's session logs wait in Redis for about a minute before a worker seals and uploads them.
// They are best effort: a row over a cap, or still unshipped an hour after it was buffered, is dropped and counted.

// What the buffer may hold, in row bytes (the record's JSON plus a fixed allowance for the stream entry).
export const MCP_SESSION_LOG_GLOBAL_CAP_BYTES = 64 * 1024 * 1024;
export const MCP_SESSION_LOG_ORG_CAP_BYTES = 8 * 1024 * 1024;
export const MCP_SESSION_LOG_SESSION_CAP_BYTES = 4 * 1024 * 1024;
export const MCP_SESSION_LOG_MAX_ROW_BYTES = 16 * 1024;
// Counted for each row on top of its JSON: the stream entry, its id and the time field.
export const MCP_SESSION_LOG_ROW_OVERHEAD_BYTES = 96;

// A session is uploaded at once when it reaches either, well below its cap, so an app can't fill its buffer and have
// its later calls dropped before an upload starts.
export const MCP_SESSION_LOG_FLUSH_TRIGGER_ROWS = 1_000;
export const MCP_SESSION_LOG_FLUSH_TRIGGER_BYTES = 1024 * 1024;

// The byte counters are never refreshed, so one that drifted high can't block a session, org or the instance for long.
export const MCP_SESSION_LOG_COUNTER_TTL_SECONDS = 60 * 60;
// Rows still buffered this long after they arrived are dropped by the sweep.
export const MCP_SESSION_LOG_MAX_ROW_AGE_MS = 60 * 60 * 1000;
// A session's rows, meta and the index expire this long after the last row was added, in case the sweep stops.
export const MCP_SESSION_LOG_IDLE_TTL_SECONDS = 2 * 60 * 60;

// One chunk, as the CLI seals them (session_log.go): at most 1,000 records and 4 MiB of JSON, spanning at most
// 10 minutes, because Infisical lists a date range from 11 minutes past its end.
export const MCP_SESSION_LOG_CHUNK_MAX_ROWS = 1_000;
export const MCP_SESSION_LOG_CHUNK_MAX_PLAINTEXT_BYTES = 4 * 1024 * 1024;
export const MCP_SESSION_LOG_CHUNK_MAX_SPAN_MS = 10 * 60 * 1000;
// What `"ts":"…","seq":…,` adds to each record in the chunk, counted toward the plaintext limit.
export const MCP_SESSION_LOG_CHUNK_RECORD_OVERHEAD_BYTES = 64;
// A job uploads at most this many chunks before leaving the rest to the next job for the session.
export const MCP_SESSION_LOG_MAX_CHUNKS_PER_JOB = 8;

// Writes to Redis one API pod may have in flight. Past it, new rows are dropped rather than queued in memory.
export const MCP_SESSION_LOG_MAX_WRITES_IN_FLIGHT = 2_000;

export const MCP_SESSION_LOG_FLUSH_CONCURRENCY = 16;

// After a storage failure, a project's uploads wait 1 minute, then twice as long after each failure, up to 30 minutes.
// One upload probes when the wait ends; a success clears it.
export const MCP_SESSION_LOG_STORAGE_BACKOFF_MIN_MS = 60 * 1000;
export const MCP_SESSION_LOG_STORAGE_BACKOFF_MAX_MS = 30 * 60 * 1000;
export const MCP_SESSION_LOG_STORAGE_PROBE_TTL_SECONDS = 5 * 60;
