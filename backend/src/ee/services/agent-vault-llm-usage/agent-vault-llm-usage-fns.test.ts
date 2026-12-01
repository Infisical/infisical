import { describe, expect, test, vi } from "vitest";

import { logger } from "@app/lib/logger";

import { priceChunkLlmUsage, toSessionLlmUsageView } from "./agent-vault-llm-usage-fns";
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
  webSearchRequests: 0,
  ...overrides
});

describe("priceChunkLlmUsage", () => {
  test("prices each band separately before summing a model's row", () => {
    const { rows } = priceChunkLlmUsage({
      calls: [entry(), entry({ promptBand: "up_to_200k", requests: 2 })],
      unknown: []
    });
    expect(rows).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        model: "claude-haiku-5-5",
        requests: 3,
        inputTokens: 2 * MILLION,
        // $0.10 for the small prompts plus $0.50 for the large ones.
        estimatedCostNanoUsd: 600_000_000,
        unpricedRequests: 0
      })
    ]);
  });

  test("keeps the tokens of calls it can't price and counts them as unpriced", () => {
    const { rows } = priceChunkLlmUsage({
      calls: [entry({ speed: "fast", requests: 4 }), entry()],
      unknown: []
    });
    expect(rows[0]).toMatchObject({
      requests: 5,
      inputTokens: 2 * MILLION,
      unpricedRequests: 4,
      estimatedCostNanoUsd: 100_000_000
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

describe("toSessionLlmUsageView", () => {
  test("is null for a session with no LLM requests", () => {
    expect(toSessionLlmUsageView([], [])).toBeNull();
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

  test("is optional", () => {
    expect(AgentVaultSessionLogLlmUsageSchema.parse(undefined)).toBeUndefined();
    expect(AgentVaultSessionLogLlmUsageSchema.parse(usage)).toEqual(usage);
  });
});
