import { estimateLlmCallCostNanoUsd } from "./agent-vault-llm-pricing";
import { TAgentVaultSessionLogLlmUsage, TAgentVaultSessionLlmUsageView } from "./agent-vault-llm-usage-schemas";

export type TLlmUsageRowDelta = {
  provider: string;
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWrite5mInputTokens: number;
  cacheWrite1hInputTokens: number;
  webSearchRequests: number;
  estimatedCostNanoUsd: number;
  unpricedRequests: number;
};

export type TLlmUnknownUsageRowDelta = { provider: string; reason: string; requests: number };

// Prices each call on its own (speed, tier, region and prompt band all change the price), then sums per stored row.
// Sorted so concurrent chunks for one session take the rows' locks in the same order.
export const priceChunkLlmUsage = (usage: TAgentVaultSessionLogLlmUsage) => {
  const rows = new Map<string, TLlmUsageRowDelta>();
  for (const call of usage.calls) {
    const model = call.model ?? "";
    const key = `${call.provider}\u0000${model}`;
    const row = rows.get(key) ?? {
      provider: call.provider,
      model,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWrite5mInputTokens: 0,
      cacheWrite1hInputTokens: 0,
      webSearchRequests: 0,
      estimatedCostNanoUsd: 0,
      unpricedRequests: 0
    };
    row.requests += call.requests;
    row.inputTokens += call.inputTokens;
    row.outputTokens += call.outputTokens;
    row.cacheReadInputTokens += call.cacheReadInputTokens;
    row.cacheWrite5mInputTokens += call.cacheWrite5mInputTokens;
    row.cacheWrite1hInputTokens += call.cacheWrite1hInputTokens;
    row.webSearchRequests += call.webSearchRequests;

    const cost = estimateLlmCallCostNanoUsd(call);
    if (cost === null) {
      row.unpricedRequests += call.requests;
    } else {
      row.estimatedCostNanoUsd += cost;
    }
    rows.set(key, row);
  }

  const unknown = new Map<string, TLlmUnknownUsageRowDelta>();
  for (const entry of usage.unknown) {
    const key = `${entry.provider}\u0000${entry.reason}`;
    const row = unknown.get(key) ?? { provider: entry.provider, reason: entry.reason, requests: 0 };
    row.requests += entry.requests;
    unknown.set(key, row);
  }

  const byKey = <T>(entries: Map<string, T>) => [...entries.keys()].sort().map((key) => entries.get(key) as T);

  return { rows: byKey(rows), unknownRows: byKey(unknown) };
};

const toUsd = (nanoUsd: number) => nanoUsd / 1e9;

export const toSessionLlmUsageView = (
  rows: TLlmUsageRowDelta[],
  unknownRows: TLlmUnknownUsageRowDelta[]
): TAgentVaultSessionLlmUsageView | null => {
  if (!rows.length && !unknownRows.length) return null;

  const models = rows
    .map((row) => ({
      provider: row.provider,
      model: row.model || null,
      requests: row.requests,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadInputTokens: row.cacheReadInputTokens,
      cacheWriteInputTokens: row.cacheWrite5mInputTokens + row.cacheWrite1hInputTokens,
      webSearchRequests: row.webSearchRequests,
      estimatedCostUsd: toUsd(row.estimatedCostNanoUsd),
      unpricedRequests: row.unpricedRequests,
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
