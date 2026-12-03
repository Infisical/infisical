import { describe, expect, test } from "vitest";

import { estimateLlmCallCostNanoUsd, normalizeLlmModelId, TPricedLlmCall } from "./agent-vault-llm-pricing";

const MILLION = 1_000_000;
const USD = 1e9;

const call = (overrides: Partial<TPricedLlmCall> = {}): TPricedLlmCall => ({
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  promptBand: "up_to_100k",
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWrite5mInputTokens: 0,
  cacheWrite1hInputTokens: 0,
  cacheWrite30mInputTokens: 0,
  cacheWrite12hInputTokens: 0,
  webSearchRequests: 0,
  ...overrides
});

describe("estimateLlmCallCostNanoUsd: Anthropic", () => {
  test("prices every token kind at the model's rates", () => {
    const cost = estimateLlmCallCostNanoUsd(
      call({
        inputTokens: MILLION,
        outputTokens: MILLION,
        cacheReadInputTokens: MILLION,
        cacheWrite5mInputTokens: MILLION,
        cacheWrite1hInputTokens: MILLION
      })
    );
    // Sonnet 5.5: $2 in, $10 out, $0.10 cache read, $2.50 5m write, $4 1h write.
    expect(cost).toBe(18.6 * USD);
  });

  test("a dated snapshot costs what its alias costs", () => {
    expect(estimateLlmCallCostNanoUsd(call({ model: "claude-haiku-4-5-20251001", inputTokens: MILLION }))).toBe(
      1 * USD
    );
  });

  test("Haiku 5.5 charges more once a request's prompt passes 100,000 tokens", () => {
    const small = call({ model: "claude-haiku-5-5", inputTokens: MILLION, outputTokens: MILLION });
    expect(estimateLlmCallCostNanoUsd(small)).toBe(0.6 * USD);
    expect(estimateLlmCallCostNanoUsd({ ...small, promptBand: "up_to_200k" })).toBe(3 * USD);
    expect(estimateLlmCallCostNanoUsd({ ...small, promptBand: "over_272k" })).toBe(3 * USD);
  });

  test("other models charge the same at any prompt size", () => {
    const big = call({ inputTokens: MILLION, promptBand: "over_272k" });
    expect(estimateLlmCallCostNanoUsd(big)).toBe(2 * USD);
  });

  test("fast mode uses fast prices, with the model's cache multipliers on top", () => {
    const fast = call({
      model: "claude-opus-5-5",
      speed: "fast",
      inputTokens: MILLION,
      outputTokens: MILLION,
      cacheReadInputTokens: MILLION,
      cacheWrite5mInputTokens: MILLION
    });
    // $8 in, $40 out, cache read 0.05x of $8, 5m write 1.25x of $8.
    expect(estimateLlmCallCostNanoUsd(fast)).toBe(58.4 * USD);
  });

  test("fast mode on a model without a fast price is unpriced", () => {
    expect(estimateLlmCallCostNanoUsd(call({ speed: "fast", inputTokens: MILLION }))).toBeNull();
  });

  test("US-only inference costs 1.1x on every token kind but not on web searches", () => {
    const us = call({ inferenceGeo: "us", inputTokens: MILLION, outputTokens: MILLION, webSearchRequests: 1000 });
    expect(estimateLlmCallCostNanoUsd(us)).toBe(13.2 * USD + 10 * USD);
    expect(estimateLlmCallCostNanoUsd({ ...us, inferenceGeo: "global" })).toBe(12 * USD + 10 * USD);
  });

  test("an inference region with no known price is unpriced", () => {
    expect(estimateLlmCallCostNanoUsd(call({ inferenceGeo: "eu", inputTokens: 1 }))).toBeNull();
  });
});

describe("estimateLlmCallCostNanoUsd: OpenAI", () => {
  const openAi = (overrides: Partial<TPricedLlmCall> = {}) =>
    call({
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: MILLION,
      cacheReadInputTokens: MILLION,
      outputTokens: MILLION,
      ...overrides
    });

  test("prices input, cached input and output at the standard tier", () => {
    expect(estimateLlmCallCostNanoUsd(openAi())).toBe(17.75 * USD);
    expect(estimateLlmCallCostNanoUsd(openAi({ serviceTier: "default" }))).toBe(17.75 * USD);
  });

  test("a prompt over 272,000 tokens uses the long-context prices", () => {
    expect(estimateLlmCallCostNanoUsd(openAi({ promptBand: "over_272k" }))).toBe(28 * USD);
    expect(estimateLlmCallCostNanoUsd(openAi({ promptBand: "up_to_272k" }))).toBe(17.75 * USD);
  });

  test("flex and priority use their own price tables", () => {
    expect(estimateLlmCallCostNanoUsd(openAi({ serviceTier: "flex" }))).toBe(8.88 * USD);
    expect(estimateLlmCallCostNanoUsd(openAi({ serviceTier: "priority" }))).toBe(35.5 * USD);
  });

  test("web searches add no fee, since OpenAI's usage doesn't count them", () => {
    expect(estimateLlmCallCostNanoUsd(openAi({ webSearchRequests: 2 }))).toBe(estimateLlmCallCostNanoUsd(openAi()));
  });

  test("GPT-5.6 and later bill cache writes at 1.25x input for 30 minutes and 2.5x for 12 hours", () => {
    const writes = { inputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0 };
    expect(
      estimateLlmCallCostNanoUsd(openAi({ model: "gpt-5.6-sol", ...writes, cacheWrite30mInputTokens: MILLION }))
    ).toBe(6.25 * USD);
    expect(
      estimateLlmCallCostNanoUsd(openAi({ model: "gpt-5.6-sol", ...writes, cacheWrite12hInputTokens: MILLION }))
    ).toBe(12.5 * USD);
    expect(
      estimateLlmCallCostNanoUsd(
        openAi({ model: "gpt-5.6-sol", ...writes, promptBand: "over_272k", cacheWrite30mInputTokens: MILLION })
      )
    ).toBe(12.5 * USD);
  });

  test("older models write to the cache at the input price", () => {
    expect(
      estimateLlmCallCostNanoUsd(
        openAi({
          model: "gpt-5.5",
          inputTokens: 0,
          cacheReadInputTokens: 0,
          outputTokens: 0,
          cacheWrite30mInputTokens: MILLION
        })
      )
    ).toBe(5 * USD);
  });

  test("prices the Codex and ChatGPT models", () => {
    expect(estimateLlmCallCostNanoUsd(openAi({ model: "gpt-5.3-codex" }))).toBe(15.925 * USD);
    expect(estimateLlmCallCostNanoUsd(openAi({ model: "gpt-5.3-codex", serviceTier: "priority" }))).toBe(31.85 * USD);
    expect(estimateLlmCallCostNanoUsd(openAi({ model: "chat-latest" }))).toBe(35.5 * USD);
  });

  test("a tier the model has no price for is unpriced", () => {
    expect(estimateLlmCallCostNanoUsd(openAi({ serviceTier: "scale" }))).toBeNull();
    expect(estimateLlmCallCostNanoUsd(openAi({ model: "gpt-5-pro", serviceTier: "flex" }))).toBeNull();
  });

  test("a dated snapshot costs what its alias costs", () => {
    expect(estimateLlmCallCostNanoUsd(openAi({ model: "gpt-4o-2024-08-06", cacheReadInputTokens: 0 }))).toBe(
      12.5 * USD
    );
  });
});

describe("estimateLlmCallCostNanoUsd: nothing to price", () => {
  test.each([
    ["an unknown model", call({ model: "claude-unreleased-9" })],
    ["no model", call({ model: undefined })],
    ["a model name that is an object prototype key", call({ model: "constructor" })],
    ["an unknown provider", call({ provider: "google", model: "gemini-3" })],
    ["an unknown prompt band", call({ promptBand: "up_to_1m" })]
  ])("%s is unpriced", (_, unpriced) => {
    expect(estimateLlmCallCostNanoUsd(unpriced)).toBeNull();
  });
});

describe("normalizeLlmModelId", () => {
  test.each([
    ["claude-sonnet-4-20250514", "claude-sonnet-4"],
    ["gpt-4o-2024-08-06", "gpt-4o"],
    [" GPT-5.4 ", "gpt-5.4"],
    ["gpt-5.4-mini", "gpt-5.4-mini"]
  ])("%s reads as %s", (model, normalized) => {
    expect(normalizeLlmModelId(model)).toBe(normalized);
  });
});
