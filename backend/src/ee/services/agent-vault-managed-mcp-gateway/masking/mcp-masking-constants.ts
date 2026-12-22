export const MCP_MASKED_VALUE = "[MASKED]";
export const MCP_MASKED_JSON_VALUE = `"${MCP_MASKED_VALUE}"`;

export const MCP_MASKING_MAX_JSON_ELEMENTS = 250_000;
export const MCP_MASKING_MAX_JSON_DEPTH = 512;
// How deep JSON held in a string value is opened, as an MCP tool result holds its output (the CLI's
// maxNestedJSONStrings).
export const MCP_MASKING_MAX_NESTED_JSON_STRINGS = 4;
// Stricter than the CLI, which shares a process-wide budget: without it, 20 patterns over 2 MiB of matching text keep
// the event loop busy for seconds.
export const MCP_MASKING_MAX_MATCHES = 100_000;
export const MCP_MASKING_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const MCP_MASKING_COMBINED_MAX_MEM = 16 * 1024 * 1024;

// Worded as the CLI's errResponseUnmaskable errors, which its MCP gateway shows the member in the withheld reply, with
// Agent Vault where the CLI says "the proxy": the managed MCP gateway has no proxy.
const CANT_MASK = "so Agent Vault can't mask it";

export const MCP_MASKING_WITHHELD_REASONS = {
  tooDeep: `the JSON is nested more than ${MCP_MASKING_MAX_JSON_DEPTH} levels deep, ${CANT_MASK}`,
  nestedStrings: `the JSON is nested inside strings more than ${MCP_MASKING_MAX_NESTED_JSON_STRINGS} times, ${CANT_MASK}`,
  tooManyElements: `it holds more JSON values than Agent Vault has room for, ${CANT_MASK}`,
  tooManyMatches: `it holds more values to mask than Agent Vault has room for, ${CANT_MASK}`,
  ruledKeyContainer: `it holds a masked JSON key whose value is an object or an array in text that isn't JSON Agent Vault can read, ${CANT_MASK}`,
  tooLarge: `the masked response is larger than ${MCP_MASKING_MAX_OUTPUT_BYTES / (1024 * 1024)} MiB, ${CANT_MASK}`,
  failed: `the masking rules couldn't be applied to it, ${CANT_MASK}`,
  tooSlow: `applying the masking rules to it took too long, ${CANT_MASK}`,
  busy: `too many responses are waiting to be masked right now, ${CANT_MASK}`
} as const;

// The masking child process. One job runs at a time, so these bound how long a reply can wait behind others.
export const MCP_MASK_POOL_LIMITS = {
  maxQueuedPerOrg: 16,
  maxQueued: 128,
  maxWaitMs: 10_000,
  // A job's time limit grows with its size up to the cap: min(maxJobMs, jobBaseMs + jobMsPerMiB per MiB).
  jobBaseMs: 1_000,
  jobMsPerMiB: 1_000,
  maxJobMs: 3_000,
  // A killed job is charged this many times its limit, so an org can't keep the child busy at the price of the limit.
  timeoutChargeMultiplier: 5,
  startTimeoutMs: 10_000,
  // More failed starts than this in a window stop the pool, which then withholds every reply until it reopens.
  maxFailedStarts: 10,
  failedStartWindowMs: 60_000,
  unavailableMs: 30_000,
  childMaxOldSpaceMb: 256,
  // A compiled rule set holds native RE2 memory the heap limit above doesn't count, tens of MiB once its patterns have
  // run over a large reply, and dropping one frees nothing until the next collection. So few are kept, and a child past
  // this much memory is replaced after the reply it just masked.
  childMaxCachedMaskers: 8,
  childMaxRssMb: 768,
  stderrTailBytes: 2_048
} as const;
