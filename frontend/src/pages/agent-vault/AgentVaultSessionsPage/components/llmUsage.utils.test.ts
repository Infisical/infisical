import { describe, expect, it } from "vitest";

import {
  formatEstimatedCostUsd,
  formatTokenCount,
  hasLlmEstimate,
  llmEstimateExclusions,
  llmProviderLabel,
  llmUnknownUsageMessage,
  sessionLogLlmTotals
} from "./llmUsage.utils";

describe("formatEstimatedCostUsd", () => {
  it.each([
    [0, "$0.00"],
    [0.00004, "<$0.0001"],
    [0.0042, "$0.0042"],
    [0.98765, "$0.9877"],
    [1.8423, "$1.84"],
    [12345.678, "$12,345.68"]
  ])("formats %s as %s", (usd, text) => {
    expect(formatEstimatedCostUsd(usd)).toBe(text);
  });
});

describe("formatTokenCount", () => {
  it.each([
    [950, "950"],
    [1250, "1.3K"],
    [2_310_000, "2.3M"]
  ])("formats %s as %s", (tokens, text) => {
    expect(formatTokenCount(tokens)).toBe(text);
  });
});

describe("llmEstimateExclusions", () => {
  it("is null when the estimate covers every request", () => {
    expect(llmEstimateExclusions({ unknownRequests: 0, unpricedRequests: 0 })).toBeNull();
  });

  it("names what the estimate leaves out", () => {
    expect(llmEstimateExclusions({ unknownRequests: 1, unpricedRequests: 0 })).toBe(
      "Excludes 1 request with unknown usage."
    );
    expect(llmEstimateExclusions({ unknownRequests: 3, unpricedRequests: 2 })).toBe(
      "Excludes 3 requests with unknown usage and 2 requests with no list price."
    );
  });
});

describe("llmProviderLabel", () => {
  it.each([
    ["anthropic", "Anthropic"],
    ["openai", "OpenAI"],
    ["google", "google"],
    ["__proto__", "__proto__"],
    ["constructor", "constructor"]
  ])("labels %s as %s", (provider, label) => {
    expect(llmProviderLabel(provider)).toBe(label);
  });
});

describe("hasLlmEstimate", () => {
  it("is true while at least one request was priced", () => {
    expect(hasLlmEstimate({ requests: 5, unknownRequests: 3, unpricedRequests: 1 })).toBe(true);
  });

  it("is false when every request was left out", () => {
    expect(hasLlmEstimate({ requests: 5, unknownRequests: 3, unpricedRequests: 2 })).toBe(false);
  });
});

describe("llmUnknownUsageMessage", () => {
  it("tells the user how to count an OpenAI stream", () => {
    expect(llmUnknownUsageMessage("stream_without_usage")).toContain(
      "Set `stream_options.include_usage` to `true`"
    );
  });

  it("still says something true for a reason it doesn't know", () => {
    expect(llmUnknownUsageMessage("some_new_reason")).toBe(
      "The proxy couldn't read this request's usage."
    );
  });
});

describe("sessionLogLlmTotals", () => {
  it("adds up every model that ran for the request", () => {
    const call = {
      model: "m",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 100,
      cacheWrite5mInputTokens: 3,
      cacheWrite1hInputTokens: 2,
      webSearchRequests: 1
    };
    expect(
      sessionLogLlmTotals({ provider: "anthropic", streamed: true, calls: [call, call] })
    ).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      cacheReadInputTokens: 200,
      cacheWriteInputTokens: 10,
      webSearchRequests: 2
    });
  });

  it("is zero for a request whose usage is unknown", () => {
    expect(
      sessionLogLlmTotals({ provider: "openai", streamed: true, unknownReason: "incomplete" })
    ).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });
});
