import { estimateLlmCallCostNanoUsd } from "./agent-vault-llm-pricing";
import { TAgentVaultSessionLogLlmUsage, TAgentVaultSessionLlmUsageView } from "./agent-vault-llm-usage-schemas";

export type TLlmUsageCounters = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWrite5mInputTokens: number;
  cacheWrite1hInputTokens: number;
  cacheWrite30mInputTokens: number;
  cacheWrite12hInputTokens: number;
  webSearchRequests: number;
  estimatedCostNanoUsd: number;
  unpricedRequests: number;
  calls: number;
  unpricedCalls: number;
};

// A stored row keeps everything its price depended on, so a wrong price in the table can be corrected by recomputing
// the rows it priced. Empty strings, not nulls, so the unique key still merges rows that lack one.
export const AGENT_VAULT_LLM_USAGE_KEY_COLUMNS = [
  "provider",
  "model",
  "speed",
  "serviceTier",
  "inferenceGeo",
  "promptBand"
] as const;

export type TLlmUsageRowKey = Record<(typeof AGENT_VAULT_LLM_USAGE_KEY_COLUMNS)[number], string>;

export type TLlmUsageRowDelta = TLlmUsageRowKey & TLlmUsageCounters;

export type TLlmUnknownUsageRowDelta = { provider: string; reason: string; requests: number };

// The proxy names the models and reasons, so a hostile one could grow a session's rows without bound. Past these caps
// new rows fold into one shared row per table, keeping their tokens, cost and counts but not their names.
export const AGENT_VAULT_LLM_USAGE_MAX_ROWS_PER_SESSION = 100;
export const AGENT_VAULT_LLM_USAGE_MAX_REASONS_PER_SESSION = 16;
export const AGENT_VAULT_LLM_USAGE_OTHER = "other";

// Counters stop here rather than overflow: about $9 million in nano-USD, and still exact as a JS number. Only values a
// proxy made up can reach it, and a stored counter past bigint would fail every later write for the session.
export const AGENT_VAULT_LLM_USAGE_MAX_COUNTER = Number.MAX_SAFE_INTEGER;

const addCounter = (a: number, b: number) => Math.min(a + b, AGENT_VAULT_LLM_USAGE_MAX_COUNTER);

export const llmUsageRowKey = (row: TLlmUsageRowKey) =>
  AGENT_VAULT_LLM_USAGE_KEY_COLUMNS.map((column) => row[column]).join("\u0000");

export const llmUnknownRowKey = (row: Pick<TLlmUnknownUsageRowDelta, "provider" | "reason">) =>
  `${row.provider}\u0000${row.reason}`;

export const AGENT_VAULT_LLM_USAGE_COUNTERS = [
  "requests",
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheWrite5mInputTokens",
  "cacheWrite1hInputTokens",
  "cacheWrite30mInputTokens",
  "cacheWrite12hInputTokens",
  "webSearchRequests",
  "estimatedCostNanoUsd",
  "unpricedRequests",
  "calls",
  "unpricedCalls"
] as const;

const capRows = <T extends { provider: string; requests: number }>(
  rows: T[],
  existingKeys: Set<string>,
  {
    max,
    keyOf,
    toOther,
    add
  }: { max: number; keyOf: (row: T) => string; toOther: (row: T) => T; add: (a: T, b: T) => T }
) => {
  const keys = new Set(existingKeys);
  const capped = new Map<string, T>();
  for (const row of rows) {
    let target = row;
    if (!keys.has(keyOf(row))) {
      // One slot stays free for the shared row.
      if (keys.size < max - 1) {
        keys.add(keyOf(row));
      } else {
        target = toOther(row);
        keys.add(keyOf(target));
      }
    }
    const key = keyOf(target);
    const existing = capped.get(key);
    capped.set(key, existing ? add(existing, target) : { ...target });
  }
  return [...capped.keys()].sort().map((key) => capped.get(key) as T);
};

export const capSessionLlmUsageRows = (rows: TLlmUsageRowDelta[], existingKeys: Set<string>) =>
  capRows(rows, existingKeys, {
    max: AGENT_VAULT_LLM_USAGE_MAX_ROWS_PER_SESSION,
    keyOf: llmUsageRowKey,
    toOther: (row) => ({
      ...row,
      provider: AGENT_VAULT_LLM_USAGE_OTHER,
      model: "",
      speed: "",
      serviceTier: "",
      inferenceGeo: "",
      promptBand: ""
    }),
    add: (a, b) => ({
      ...a,
      ...(Object.fromEntries(
        AGENT_VAULT_LLM_USAGE_COUNTERS.map((column) => [column, addCounter(a[column], b[column])])
      ) as TLlmUsageCounters)
    })
  });

export const capSessionLlmUnknownRows = (rows: TLlmUnknownUsageRowDelta[], existingKeys: Set<string>) =>
  capRows(rows, existingKeys, {
    max: AGENT_VAULT_LLM_USAGE_MAX_REASONS_PER_SESSION,
    keyOf: llmUnknownRowKey,
    toOther: (row) => ({ ...row, provider: AGENT_VAULT_LLM_USAGE_OTHER, reason: AGENT_VAULT_LLM_USAGE_OTHER }),
    add: (a, b) => ({ ...a, requests: a.requests + b.requests })
  });

// Prices each call on its own, since speed, tier, region and prompt band all change the price. Sorted so concurrent
// chunks for one session take the rows' locks in the same order.
export const priceChunkLlmUsage = (usage: TAgentVaultSessionLogLlmUsage) => {
  const rows = new Map<string, TLlmUsageRowDelta>();
  for (const call of usage.calls) {
    const rowKey: TLlmUsageRowKey = {
      provider: call.provider,
      model: call.model ?? "",
      speed: call.speed ?? "",
      serviceTier: call.serviceTier ?? "",
      inferenceGeo: call.inferenceGeo ?? "",
      promptBand: call.promptBand
    };
    const key = llmUsageRowKey(rowKey);
    const row = rows.get(key) ?? {
      ...rowKey,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWrite5mInputTokens: 0,
      cacheWrite1hInputTokens: 0,
      cacheWrite30mInputTokens: 0,
      cacheWrite12hInputTokens: 0,
      webSearchRequests: 0,
      estimatedCostNanoUsd: 0,
      unpricedRequests: 0,
      calls: 0,
      unpricedCalls: 0
    };
    row.requests = addCounter(row.requests, call.requests);
    row.inputTokens = addCounter(row.inputTokens, call.inputTokens);
    row.outputTokens = addCounter(row.outputTokens, call.outputTokens);
    row.cacheReadInputTokens = addCounter(row.cacheReadInputTokens, call.cacheReadInputTokens);
    row.cacheWrite5mInputTokens = addCounter(row.cacheWrite5mInputTokens, call.cacheWrite5mInputTokens);
    row.cacheWrite1hInputTokens = addCounter(row.cacheWrite1hInputTokens, call.cacheWrite1hInputTokens);
    row.cacheWrite30mInputTokens = addCounter(row.cacheWrite30mInputTokens, call.cacheWrite30mInputTokens);
    row.cacheWrite12hInputTokens = addCounter(row.cacheWrite12hInputTokens, call.cacheWrite12hInputTokens);
    row.webSearchRequests = addCounter(row.webSearchRequests, call.webSearchRequests);

    // An older CLI sends no call count and counted one request per call.
    const calls = call.calls ?? Math.max(call.requests, 1);
    row.calls = addCounter(row.calls, calls);

    const cost = estimateLlmCallCostNanoUsd(call);
    if (cost === null) {
      row.unpricedRequests = addCounter(row.unpricedRequests, call.requests);
      row.unpricedCalls = addCounter(row.unpricedCalls, calls);
    } else {
      row.estimatedCostNanoUsd = addCounter(row.estimatedCostNanoUsd, cost);
    }
    rows.set(key, row);
  }

  const unknown = new Map<string, TLlmUnknownUsageRowDelta>();
  for (const entry of usage.unknown) {
    const key = llmUnknownRowKey(entry);
    const row = unknown.get(key) ?? { provider: entry.provider, reason: entry.reason, requests: 0 };
    row.requests += entry.requests;
    unknown.set(key, row);
  }

  const byKey = <T>(entries: Map<string, T>) => [...entries.keys()].sort().map((key) => entries.get(key) as T);

  return { rows: byKey(rows), unknownRows: byKey(unknown) };
};

const toUsd = (nanoUsd: number) => nanoUsd / 1e9;

type TStoredLlmUsageRow = Pick<TLlmUsageRowDelta, "provider" | "model"> & TLlmUsageCounters;

export const toSessionLlmUsageView = (
  rows: TStoredLlmUsageRow[],
  unknownRows: TLlmUnknownUsageRowDelta[]
): TAgentVaultSessionLlmUsageView | null => {
  if (!rows.length && !unknownRows.length) return null;

  // Stored rows split each model by speed, tier, region and prompt band; the view shows one entry per model.
  const perModel = new Map<string, TStoredLlmUsageRow>();
  for (const row of rows) {
    const key = `${row.provider}\u0000${row.model}`;
    const existing = perModel.get(key);
    perModel.set(
      key,
      existing
        ? {
            ...existing,
            ...(Object.fromEntries(
              AGENT_VAULT_LLM_USAGE_COUNTERS.map((column) => [column, existing[column] + row[column]])
            ) as TLlmUsageCounters)
          }
        : { ...row }
    );
  }

  const models = [...perModel.values()]
    .map((row) => ({
      provider: row.provider,
      model: row.model || null,
      requests: row.requests,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadInputTokens: row.cacheReadInputTokens,
      cacheWriteInputTokens:
        row.cacheWrite5mInputTokens +
        row.cacheWrite1hInputTokens +
        row.cacheWrite30mInputTokens +
        row.cacheWrite12hInputTokens,
      webSearchRequests: row.webSearchRequests,
      estimatedCostUsd: toUsd(row.estimatedCostNanoUsd),
      unpricedRequests: row.unpricedRequests,
      calls: row.calls,
      unpricedCalls: row.unpricedCalls,
      estimatedCostNanoUsd: row.estimatedCostNanoUsd
    }))
    .sort((a, b) => b.estimatedCostNanoUsd - a.estimatedCostNanoUsd || b.requests - a.requests);

  const sum = (pick: (model: (typeof models)[number]) => number) =>
    models.reduce((total, model) => total + pick(model), 0);
  const unknownRequests = unknownRows.reduce((total, row) => total + row.requests, 0);

  return {
    estimatedCostUsd: toUsd(sum((model) => model.estimatedCostNanoUsd)),
    requests: sum((model) => model.requests) + unknownRequests,
    inputTokens: sum((model) => model.inputTokens),
    outputTokens: sum((model) => model.outputTokens),
    cacheReadInputTokens: sum((model) => model.cacheReadInputTokens),
    cacheWriteInputTokens: sum((model) => model.cacheWriteInputTokens),
    unpricedRequests: sum((model) => model.unpricedRequests),
    unknownRequests,
    models: models.map(({ estimatedCostNanoUsd: _, ...model }) => model),
    unknown: [...unknownRows].sort((a, b) => b.requests - a.requests)
  };
};
