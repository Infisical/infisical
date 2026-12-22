// Every limit the managed MCP gateway enforces, as code constants: a tenant on a shared API pod may degrade its own
// org, never crash a pod or reach anything internal. See the Agent Vault AGENTS.md before changing one.

export const MCP_LIMITS = {
  requestBodyBytes: 1024 * 1024,
  upstreamReplyBytes: 2 * 1024 * 1024,
  mergedToolListBytes: 4 * 1024 * 1024,
  maxJsonElements: 250_000,
  maxJsonDepth: 512,

  // Calls in flight: every upstream request on this pod, and tool calls per sign-in and per org across pods.
  podCallSlots: 64,
  // An org's share of one pod's slots where tenants share pods.
  orgPodCallSlots: 16,
  podCallSlotWaitMs: 1_000,
  signInCallSlots: 16,
  orgCallSlots: 64,
  callSlotExpirySeconds: 60,
  callSlotRenewMs: 20_000,

  // Rate windows, each a fixed 60 second window.
  rateWindowSeconds: 60,
  orgRequestsPerMinute: 3_000,
  freeTierOrgRequestsPerMinute: 300,
  orgHostRequestsPerMinute: 600,
  hostRequestsPerMinute: 20_000,
  unauthenticatedRequestsPerIpPerMinute: 600,
  toolListsPerSignInPerMinute: 30,

  // Masking time charged to the root org per minute, in milliseconds.
  maskingBudgetMsPerMinute: 120_000,
  freeTierMaskingBudgetMsPerMinute: 12_000,

  // Request bodies being read at once, each up to requestBodyBytes: the pod's memory for uploads, and one sign-in's share
  // of it, so slow uploads from one app can't hold the pod's memory or refuse everyone (the CLI's 256 MiB and 64 MiB).
  podBodyReads: 256,
  signInBodyReads: 64,
  bodyReadWaitMs: 1_000,

  callTimeoutMs: 5 * 60 * 1000,
  connectTimeoutMs: 5_000,
  requestBodyTimeoutMs: 30_000,
  keepAliveMs: 15_000,
  // One server's listing, the probe of a server whose protocol version isn't known yet, and a whole tools/list.
  listPerServerMs: 5_000,
  probeTimeoutMs: 5_000,
  listOverallMs: 30_000,
  listFanOut: 8,
  maxListPages: 10,
  maxToolsPerServer: 2_000,
  maxListCursor: 1_024,
  maxToolFields: 64,

  // Resolves on a cache miss, per pod, so a burst of new tokens can't take the database pool.
  resolveConcurrency: 4,
  resolveWaitMs: 5_000,

  authCacheTtlSeconds: 60,
  authCacheMaxEntryBytes: 64 * 1024,
  authCacheOrgBytesPerMinute: 16 * 1024 * 1024,
  authCacheGlobalBytesPerMinute: 64 * 1024 * 1024,

  dnsTimeoutMs: 1_000,
  dnsLookupsPerOrg: 2,
  dnsWaitMs: 1_000,
  reservedIpsMaxAgeMs: 30_000,

  versionMemoTtlSeconds: 24 * 60 * 60,

  maxProgressBytes: 64 * 1024,
  // Progress written to an app that it hasn't read yet. Past this, new notes are dropped rather than held in memory.
  maxProgressBacklogBytes: 1024 * 1024,
  maxProgressTokenLength: 256,
  maxTraceparentLength: 128,
  maxBearerLength: 8_192,
  maxLoggedName: 128
} as const;
