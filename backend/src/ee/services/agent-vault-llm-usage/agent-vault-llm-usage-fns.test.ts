import { describe, expect, test, vi } from "vitest";

import { logger } from "@app/lib/logger";

import {
  AGENT_VAULT_LLM_USAGE_MAX_COUNTER,
  AGENT_VAULT_LLM_USAGE_MAX_ROWS_PER_SESSION,
  AGENT_VAULT_LLM_USAGE_MAX_REASONS_PER_SESSION,
  capSessionLlmUnknownRows,
  capSessionLlmUsageRows,
  llmUsageRowKey,
  priceChunkLlmUsage,
  toSessionLlmUsageView
} from "./agent-vault-llm-usage-fns";
import { AgentVaultSessionLogLlmUsageSchema } from "./agent-vault-llm-usage-schemas";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const MILLION = 1_000_000;

const entry = (overrides: Record<string, unknown> = {}) => ({
  provider: "anthropic",
  model: "claude-haiku-5-5",
  promptBand: "up_to_100k",
  requests: 1,
  inputTokens: MILLION,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWrite5mInputTokens: 0,
  cacheWrite1hInputTokens: 0,
  cacheWrite30mInputTokens: 0,
  cacheWrite12hInputTokens: 0,
  webSearchRequests: 0,
  ...overrides
});

describe("priceChunkLlmUsage", () => {
  test("caps counters a proxy made up rather than letting them overflow", () => {
    const huge = entry({ model: "gpt-5.2-pro", provider: "openai", outputTokens: 1_000_000_000_000 });
    const { rows } = priceChunkLlmUsage({ calls: Array.from({ length: 100 }, () => huge), unknown: [] });
    expect(rows).toHaveLength(1);
    expect(rows[0].outputTokens).toBe(100_000_000_000_000);
    expect(rows[0].estimatedCostNanoUsd).toBe(AGENT_VAULT_LLM_USAGE_MAX_COUNTER);
  });

  test("keeps a row per pricing input, so each band keeps its own price", () => {
    const { rows } = priceChunkLlmUsage({
      calls: [entry(), entry({ promptBand: "up_to_200k", requests: 2 })],
      unknown: []
    });
    expect(rows).toEqual([
      expect.objectContaining({
        model: "claude-haiku-5-5",
        promptBand: "up_to_100k",
        requests: 1,
        estimatedCostNanoUsd: 100_000_000
      }),
      expect.objectContaining({
        model: "claude-haiku-5-5",
        promptBand: "up_to_200k",
        requests: 2,
        estimatedCostNanoUsd: 500_000_000
      })
    ]);
  });

  test("merges calls with the same pricing inputs into one row", () => {
    const { rows } = priceChunkLlmUsage({ calls: [entry(), entry({ requests: 2 })], unknown: [] });
    expect(rows).toEqual([
      expect.objectContaining({ requests: 3, inputTokens: 2 * MILLION, speed: "", serviceTier: "" })
    ]);
  });

  test("keeps the tokens of calls it can't price and counts them as unpriced", () => {
    const { rows } = priceChunkLlmUsage({ calls: [entry({ speed: "fast", requests: 4 })], unknown: [] });
    expect(rows[0]).toMatchObject({
      speed: "fast",
      requests: 4,
      inputTokens: MILLION,
      unpricedRequests: 4,
      estimatedCostNanoUsd: 0
    });
  });

  test("a call without a model gets a row of its own", () => {
    const { rows } = priceChunkLlmUsage({ calls: [entry({ model: undefined })], unknown: [] });
    expect(rows).toEqual([expect.objectContaining({ model: "", unpricedRequests: 1 })]);
  });

  test("returns rows in key order so concurrent chunks lock rows in the same order", () => {
    const { rows, unknownRows } = priceChunkLlmUsage({
      calls: [entry({ provider: "openai", model: "gpt-5" }), entry({ model: "claude-sonnet-5-5" }), entry()],
      unknown: [
        { provider: "openai", reason: "stream_without_usage", requests: 1 },
        { provider: "anthropic", reason: "incomplete", requests: 2 },
        { provider: "openai", reason: "stream_without_usage", requests: 3 }
      ]
    });
    expect(rows.map((row) => `${row.provider}/${row.model}`)).toEqual([
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-sonnet-5-5",
      "openai/gpt-5"
    ]);
    expect(unknownRows).toEqual([
      { provider: "anthropic", reason: "incomplete", requests: 2 },
      { provider: "openai", reason: "stream_without_usage", requests: 4 }
    ]);
  });
});

describe("priceChunkLlmUsage: calls", () => {
  test("counts an unpriced earlier call even though it answered no request", () => {
    const { rows } = priceChunkLlmUsage({
      calls: [
        entry({ model: "claude-research-preview-x", requests: 0, calls: 1 }),
        entry({ model: "claude-sonnet-5-5", requests: 1, calls: 1 })
      ],
      unknown: []
    });
    expect(rows).toEqual([
      expect.objectContaining({ model: "claude-research-preview-x", requests: 0, calls: 1, unpricedCalls: 1 }),
      expect.objectContaining({ model: "claude-sonnet-5-5", requests: 1, calls: 1, unpricedCalls: 0 })
    ]);
  });

  test("treats an entry from a CLI that sends no call count as one call per request", () => {
    const { rows } = priceChunkLlmUsage({ calls: [entry({ requests: 3 })], unknown: [] });
    expect(rows[0]).toMatchObject({ requests: 3, calls: 3 });
  });
});

describe("toSessionLlmUsageView", () => {
  test("is null for a session with no LLM requests", () => {
    expect(toSessionLlmUsageView([], [])).toBeNull();
  });

  test("shows one entry per model, summing its rows across prompt bands", () => {
    const { rows } = priceChunkLlmUsage({
      calls: [entry(), entry({ promptBand: "over_272k", requests: 2 })],
      unknown: []
    });
    const view = toSessionLlmUsageView(rows, []);
    expect(view?.models).toEqual([
      expect.objectContaining({
        model: "claude-haiku-5-5",
        requests: 3,
        inputTokens: 2 * MILLION,
        estimatedCostUsd: 0.6
      })
    ]);
  });

  test("totals the models, counts unknown requests and lists the most expensive model first", () => {
    const { rows, unknownRows } = priceChunkLlmUsage({
      calls: [
        entry({ model: "claude-haiku-5-5", outputTokens: 10 }),
        entry({ model: "claude-sonnet-5-5", cacheWrite5mInputTokens: 10, cacheWrite1hInputTokens: 5 })
      ],
      unknown: [{ provider: "openai", reason: "compressed", requests: 2 }]
    });
    const view = toSessionLlmUsageView(rows, unknownRows);
    expect(view).toMatchObject({
      requests: 4,
      inputTokens: 2 * MILLION,
      outputTokens: 10,
      cacheWriteInputTokens: 15,
      unknownRequests: 2,
      unpricedRequests: 0
    });
    expect(view?.models.map((model) => model.model)).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5"]);
    expect(view?.models[0]).not.toHaveProperty("estimatedCostNanoUsd");
    expect(view?.estimatedCostUsd).toBeCloseTo(2.1 + 0.000045 + 0.000005, 9);
  });
});

describe("AgentVaultSessionLogLlmUsageSchema", () => {
  const usage = { calls: [entry()], unknown: [] };

  test("accepts a provider, band or reason this server doesn't know yet", () => {
    const future = {
      calls: [entry({ provider: "google", promptBand: "up_to_1m" })],
      unknown: [{ provider: "google", reason: "new_reason", requests: 1 }]
    };
    expect(AgentVaultSessionLogLlmUsageSchema.parse(future)).toEqual(future);
  });

  test("drops usage that fails validation instead of refusing the chunk", () => {
    expect(AgentVaultSessionLogLlmUsageSchema.parse({ ...usage, calls: [entry({ inputTokens: -1 })] })).toBeUndefined();
    expect(AgentVaultSessionLogLlmUsageSchema.parse({ calls: "nope" })).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  test("accepts a model that ran without answering, which carries tokens and no requests", () => {
    const declined = { calls: [entry({ requests: 0 })], unknown: [] };
    expect(AgentVaultSessionLogLlmUsageSchema.parse(declined)).toEqual(declined);
  });

  test("defaults OpenAI's cache lifetimes for a CLI that doesn't send them", () => {
    const { cacheWrite30mInputTokens: _30m, cacheWrite12hInputTokens: _12h, ...older } = entry();
    expect(AgentVaultSessionLogLlmUsageSchema.parse({ calls: [older], unknown: [] })?.calls[0]).toMatchObject({
      cacheWrite30mInputTokens: 0,
      cacheWrite12hInputTokens: 0
    });
  });

  test("is optional", () => {
    expect(AgentVaultSessionLogLlmUsageSchema.parse(undefined)).toBeUndefined();
    expect(AgentVaultSessionLogLlmUsageSchema.parse(usage)).toEqual(usage);
  });
});

describe("capSessionLlmUsageRows", () => {
  const row = (model: string, requests = 1) => ({
    provider: "anthropic",
    model,
    speed: "",
    serviceTier: "",
    inferenceGeo: "",
    promptBand: "up_to_100k",
    requests,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadInputTokens: 0,
    cacheWrite5mInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    cacheWrite30mInputTokens: 0,
    cacheWrite12hInputTokens: 0,
    webSearchRequests: 0,
    estimatedCostNanoUsd: 100,
    unpricedRequests: 0,
    calls: 1,
    unpricedCalls: 0
  });
  const keysFor = (count: number) =>
    new Set(Array.from({ length: count }, (_, index) => llmUsageRowKey(row(`existing-${index}`))));

  test("keeps every row while the session is under its limit", () => {
    const capped = capSessionLlmUsageRows([row("a"), row("b")], keysFor(3));
    expect(capped.map((capRow) => capRow.model)).toEqual(["a", "b"]);
  });

  test("a row the session already has never moves to the shared row", () => {
    const existing = keysFor(AGENT_VAULT_LLM_USAGE_MAX_ROWS_PER_SESSION);
    existing.add(llmUsageRowKey(row("known")));
    expect(capSessionLlmUsageRows([row("known")], existing)).toEqual([row("known")]);
  });

  test("past the limit, new rows share one row that keeps their tokens and cost", () => {
    const capped = capSessionLlmUsageRows(
      [row("new-1", 2), row("new-2", 3)],
      keysFor(AGENT_VAULT_LLM_USAGE_MAX_ROWS_PER_SESSION - 1)
    );
    expect(capped).toEqual([
      {
        ...row("", 5),
        provider: "other",
        promptBand: "",
        inputTokens: 20,
        outputTokens: 10,
        estimatedCostNanoUsd: 200,
        calls: 2
      }
    ]);
  });

  test("a burst of made-up models from one chunk never takes the session past its limit", () => {
    const burst = Array.from({ length: 500 }, (_, index) => row(`made-up-${index}`));
    const capped = capSessionLlmUsageRows(burst, new Set());
    expect(capped).toHaveLength(AGENT_VAULT_LLM_USAGE_MAX_ROWS_PER_SESSION);
    expect(capped.reduce((total, capRow) => total + capRow.requests, 0)).toBe(500);
  });
});

describe("capSessionLlmUnknownRows", () => {
  test("past the limit, new reasons share one row that keeps their counts", () => {
    const burst = Array.from({ length: 40 }, (_, index) => ({ provider: "openai", reason: `r${index}`, requests: 1 }));
    const capped = capSessionLlmUnknownRows(burst, new Set());
    expect(capped).toHaveLength(AGENT_VAULT_LLM_USAGE_MAX_REASONS_PER_SESSION);
    expect(capped.find((capRow) => capRow.provider === "other")).toMatchObject({ reason: "other", requests: 25 });
  });
});
