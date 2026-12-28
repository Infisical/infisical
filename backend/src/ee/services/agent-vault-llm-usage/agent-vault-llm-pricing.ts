import { AgentVaultLlmPromptBand, AgentVaultLlmProvider } from "./agent-vault-llm-usage-enums";

// List prices in USD per million tokens, copied on 2026-12-01 from
// https://platform.claude.com/docs/en/about-claude/pricing and https://developers.openai.com/api/docs/pricing.
// Prices change by pull request, never at runtime, so air-gapped installs estimate the same way. A model missing here
// keeps its tokens and reads as unpriced.

type TAnthropicRates = {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
};

type TAnthropicModelPrice = {
  standard: TAnthropicRates;
  // Applies to a whole request once its prompt (input plus cache reads and writes) passes 100,000 tokens.
  over100kPrompt?: TAnthropicRates;
  fast?: { input: number; output: number };
};

const anthropicRates = (
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite5m = input * 1.25,
  cacheWrite1h = input * 2
): TAnthropicRates => ({ input, output, cacheRead, cacheWrite5m, cacheWrite1h });

const FABLE_5_2 = { standard: anthropicRates(8, 40, 0.2), fast: { input: 16, output: 80 } };
const FABLE_5_1 = { standard: anthropicRates(10, 50, 0.25) };
const FABLE_5 = { standard: anthropicRates(10, 50, 1) };
const OPUS_4_5_TO_5 = { standard: anthropicRates(5, 25, 0.5) };
const OPUS_4_0_AND_4_1 = { standard: anthropicRates(15, 75, 1.5) };
const SONNET_4_TO_4_6 = { standard: anthropicRates(3, 15, 0.3) };

const ANTHROPIC_PRICES: Record<string, TAnthropicModelPrice> = {
  "claude-fable-5-2": FABLE_5_2,
  "claude-mythos-5-2": FABLE_5_2,
  "claude-fable-5-1": FABLE_5_1,
  "claude-mythos-5-1": FABLE_5_1,
  "claude-fable-5": FABLE_5,
  "claude-mythos-5": FABLE_5,
  "claude-opus-5-5": { standard: anthropicRates(4, 20, 0.2), fast: { input: 8, output: 40 } },
  "claude-opus-5": { ...OPUS_4_5_TO_5, fast: { input: 10, output: 50 } },
  "claude-opus-4-8": OPUS_4_5_TO_5,
  "claude-opus-4-7": OPUS_4_5_TO_5,
  "claude-opus-4-6": OPUS_4_5_TO_5,
  "claude-opus-4-5": OPUS_4_5_TO_5,
  "claude-opus-4-1": OPUS_4_0_AND_4_1,
  "claude-opus-4": OPUS_4_0_AND_4_1,
  "claude-opus-4-0": OPUS_4_0_AND_4_1,
  "claude-sonnet-5-5": { standard: anthropicRates(2, 10, 0.1) },
  "claude-sonnet-5": { standard: anthropicRates(2, 10, 0.2) },
  "claude-sonnet-4-6": SONNET_4_TO_4_6,
  "claude-sonnet-4-5": SONNET_4_TO_4_6,
  "claude-sonnet-4": SONNET_4_TO_4_6,
  "claude-sonnet-4-0": SONNET_4_TO_4_6,
  "claude-haiku-5-5": {
    standard: anthropicRates(0.1, 0.5, 0.01),
    over100kPrompt: anthropicRates(0.5, 2.5, 0.05)
  },
  "claude-haiku-4-5": { standard: anthropicRates(1, 5, 0.1) }
};

const ANTHROPIC_WEB_SEARCH_USD = 10 / 1000;
const ANTHROPIC_US_INFERENCE_MULTIPLIER = 1.1;

type TOpenAiRates = { input: number; cachedInput: number | null; output: number };

// Long applies when one request's input passes 272,000 tokens. Where the pricing page lists no long price, the short
// price is the closest estimate.
type TOpenAiTierPrice = { short: TOpenAiRates; long?: TOpenAiRates };

type TOpenAiModelPrice = {
  standard: TOpenAiTierPrice;
  flex?: TOpenAiTierPrice;
  fast?: TOpenAiTierPrice;
  // GPT-5.6 and later bill cache writes: 1.25x the input price for the 30-minute cache and 2.5x for 12 hours, in every
  // tier and context length. Older models write to the cache for free.
  billsCacheWrites?: true;
};

const OPENAI_CACHE_WRITE_30M_MULTIPLIER = 1.25;
const OPENAI_CACHE_WRITE_12H_MULTIPLIER = 2.5;

const openAiRates = (input: number, cachedInput: number | null, output: number): TOpenAiRates => ({
  input,
  cachedInput,
  output
});

const openAiTier = (short: TOpenAiRates, long?: TOpenAiRates): TOpenAiTierPrice => ({ short, long });

const OPENAI_PRICES: Record<string, TOpenAiModelPrice> = {
  "gpt-6.2-astra": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(8, 0.4, 40), openAiRates(16, 0.8, 60)),
    fast: openAiTier(openAiRates(16, 0.8, 80), openAiRates(32, 1.6, 120))
  },
  "gpt-6.2-sol": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(2, 0.1, 10), openAiRates(4, 0.2, 15)),
    fast: openAiTier(openAiRates(4, 0.2, 20), openAiRates(8, 0.4, 30))
  },
  "gpt-6-astra": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(10, 1, 50), openAiRates(20, 2, 75)),
    flex: openAiTier(openAiRates(5, 0.5, 25), openAiRates(10, 1, 37.5)),
    fast: openAiTier(openAiRates(20, 2, 100), openAiRates(40, 4, 150))
  },
  "gpt-6.1-sol": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(2, 0.1, 10), openAiRates(4, 0.2, 15)),
    flex: openAiTier(openAiRates(1, 0.05, 5), openAiRates(2, 0.1, 7.5)),
    fast: openAiTier(openAiRates(4, 0.2, 20), openAiRates(8, 0.4, 30))
  },
  "gpt-6.1-terra": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(1, 0.05, 5), openAiRates(2, 0.1, 7.5)),
    flex: openAiTier(openAiRates(0.5, 0.025, 2.5), openAiRates(1, 0.05, 3.75)),
    fast: openAiTier(openAiRates(2, 0.1, 10), openAiRates(4, 0.2, 15))
  },
  "gpt-6-luna": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(0.1, 0.01, 0.5), openAiRates(0.2, 0.02, 0.75)),
    flex: openAiTier(openAiRates(0.05, 0.005, 0.25), openAiRates(0.1, 0.01, 0.375)),
    fast: openAiTier(openAiRates(0.2, 0.02, 1), openAiRates(0.4, 0.04, 1.5))
  },
  "gpt-6-sol": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(2, 0.2, 10), openAiRates(4, 0.4, 15)),
    flex: openAiTier(openAiRates(1, 0.1, 5), openAiRates(2, 0.2, 7.5)),
    fast: openAiTier(openAiRates(4, 0.4, 20), openAiRates(8, 0.8, 30))
  },
  "gpt-5.6-sol": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(5, 0.5, 30), openAiRates(10, 1, 45)),
    flex: openAiTier(openAiRates(2.5, 0.25, 15), openAiRates(5, 0.5, 22.5)),
    fast: openAiTier(openAiRates(10, 1, 60), openAiRates(20, 2, 90))
  },
  "gpt-5.6-terra": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(2, 0.2, 12), openAiRates(4, 0.4, 18)),
    flex: openAiTier(openAiRates(1, 0.1, 6), openAiRates(2, 0.2, 9)),
    fast: openAiTier(openAiRates(4, 0.4, 24), openAiRates(8, 0.8, 36))
  },
  "gpt-5.6-luna": {
    billsCacheWrites: true,
    standard: openAiTier(openAiRates(0.2, 0.02, 1.2), openAiRates(0.4, 0.04, 1.8)),
    flex: openAiTier(openAiRates(0.1, 0.01, 0.6), openAiRates(0.2, 0.02, 0.9)),
    fast: openAiTier(openAiRates(0.4, 0.04, 2.4), openAiRates(0.8, 0.08, 3.6))
  },
  "gpt-5.5": {
    standard: openAiTier(openAiRates(5, 0.5, 30), openAiRates(10, 1, 45)),
    flex: openAiTier(openAiRates(2.5, 0.25, 15), openAiRates(5, 0.5, 22.5)),
    fast: openAiTier(openAiRates(12.5, 1.25, 75))
  },
  "gpt-5.5-pro": {
    standard: openAiTier(openAiRates(30, null, 180), openAiRates(60, null, 270)),
    flex: openAiTier(openAiRates(15, null, 90))
  },
  "gpt-5.4": {
    standard: openAiTier(openAiRates(2.5, 0.25, 15), openAiRates(5, 0.5, 22.5)),
    flex: openAiTier(openAiRates(1.25, 0.13, 7.5), openAiRates(2.5, 0.25, 11.25)),
    fast: openAiTier(openAiRates(5, 0.5, 30))
  },
  "gpt-5.4-pro": {
    standard: openAiTier(openAiRates(30, null, 180), openAiRates(60, null, 270)),
    flex: openAiTier(openAiRates(15, null, 90), openAiRates(30, null, 135))
  },
  "gpt-5.4-mini": {
    standard: openAiTier(openAiRates(0.75, 0.075, 4.5)),
    flex: openAiTier(openAiRates(0.375, 0.0375, 2.25)),
    fast: openAiTier(openAiRates(1.5, 0.15, 9))
  },
  "gpt-5.4-nano": {
    standard: openAiTier(openAiRates(0.2, 0.02, 1.25)),
    flex: openAiTier(openAiRates(0.1, 0.01, 0.625))
  },
  "gpt-5.2": {
    standard: openAiTier(openAiRates(1.75, 0.175, 14)),
    flex: openAiTier(openAiRates(0.875, 0.0875, 7)),
    fast: openAiTier(openAiRates(3.5, 0.35, 28))
  },
  "gpt-5.2-pro": { standard: openAiTier(openAiRates(21, null, 168)) },
  "gpt-5.1": {
    standard: openAiTier(openAiRates(1.25, 0.125, 10)),
    flex: openAiTier(openAiRates(0.625, 0.0625, 5)),
    fast: openAiTier(openAiRates(2.5, 0.25, 20))
  },
  "gpt-5": {
    standard: openAiTier(openAiRates(1.25, 0.125, 10)),
    flex: openAiTier(openAiRates(0.625, 0.0625, 5)),
    fast: openAiTier(openAiRates(2.5, 0.25, 20))
  },
  "gpt-5-mini": {
    standard: openAiTier(openAiRates(0.25, 0.025, 2)),
    flex: openAiTier(openAiRates(0.125, 0.0125, 1)),
    fast: openAiTier(openAiRates(0.45, 0.045, 3.6))
  },
  "gpt-5-nano": {
    standard: openAiTier(openAiRates(0.05, 0.005, 0.4)),
    flex: openAiTier(openAiRates(0.025, 0.0025, 0.2))
  },
  "gpt-5-pro": { standard: openAiTier(openAiRates(15, null, 120)) },
  "gpt-4.1": {
    standard: openAiTier(openAiRates(2, 0.5, 8)),
    fast: openAiTier(openAiRates(3.5, 0.875, 14))
  },
  "gpt-4.1-mini": {
    standard: openAiTier(openAiRates(0.4, 0.1, 1.6)),
    fast: openAiTier(openAiRates(0.7, 0.175, 2.8))
  },
  "gpt-4o": {
    standard: openAiTier(openAiRates(2.5, 1.25, 10)),
    fast: openAiTier(openAiRates(4.25, 2.125, 17))
  },
  "gpt-4o-mini": {
    standard: openAiTier(openAiRates(0.15, 0.075, 0.6)),
    fast: openAiTier(openAiRates(0.25, 0.125, 1))
  },
  "o3-pro": { standard: openAiTier(openAiRates(20, null, 80)) },
  o3: {
    standard: openAiTier(openAiRates(2, 0.5, 8)),
    flex: openAiTier(openAiRates(1, 0.25, 4)),
    fast: openAiTier(openAiRates(3.5, 0.875, 14))
  },
  "gpt-5.3-codex": {
    standard: openAiTier(openAiRates(1.75, 0.175, 14)),
    fast: openAiTier(openAiRates(3.5, 0.35, 28))
  },
  "chat-latest": { standard: openAiTier(openAiRates(5, 0.5, 30)) }
};

export type TPricedLlmCall = {
  provider: string;
  model?: string;
  speed?: string;
  serviceTier?: string;
  inferenceGeo?: string;
  promptBand: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWrite5mInputTokens: number;
  cacheWrite1hInputTokens: number;
  cacheWrite30mInputTokens: number;
  cacheWrite12hInputTokens: number;
  webSearchRequests: number;
};

// Providers answer with the dated snapshot a request ran on (claude-haiku-4-5-20251001, gpt-4o-2024-08-06), which
// costs the same as its alias.
const DATED_SNAPSHOT_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2})$/;

export const normalizeLlmModelId = (model: string) => model.trim().toLowerCase().replace(DATED_SNAPSHOT_SUFFIX, "");

// USD per million tokens times tokens, in billionths of a dollar.
const nanoUsd = (tokens: number, usdPerMillionTokens: number) => tokens * usdPerMillionTokens * 1000;

const estimateAnthropicNanoUsd = (call: TPricedLlmCall, price: TAnthropicModelPrice): number | null => {
  let rates =
    price.over100kPrompt && call.promptBand !== AgentVaultLlmPromptBand.UpTo100k
      ? price.over100kPrompt
      : price.standard;

  if (call.speed === "fast") {
    if (!price.fast) return null;
    // Cache multipliers apply on top of fast mode's input price.
    const cacheReadMultiplier = price.standard.cacheRead / price.standard.input;
    rates = anthropicRates(price.fast.input, price.fast.output, price.fast.input * cacheReadMultiplier);
  } else if (call.speed && call.speed !== "standard") {
    return null;
  }

  let multiplier = 1;
  if (call.inferenceGeo === "us") {
    multiplier = ANTHROPIC_US_INFERENCE_MULTIPLIER;
  } else if (call.inferenceGeo && call.inferenceGeo !== "global") {
    return null;
  }

  const tokens =
    nanoUsd(call.inputTokens, rates.input) +
    nanoUsd(call.outputTokens, rates.output) +
    nanoUsd(call.cacheReadInputTokens, rates.cacheRead) +
    nanoUsd(call.cacheWrite5mInputTokens, rates.cacheWrite5m) +
    nanoUsd(call.cacheWrite1hInputTokens, rates.cacheWrite1h) +
    // OpenAI's cache lifetimes never come from Anthropic; if they do, they cost what any input token costs.
    nanoUsd(call.cacheWrite30mInputTokens + call.cacheWrite12hInputTokens, rates.input);

  return tokens * multiplier + call.webSearchRequests * ANTHROPIC_WEB_SEARCH_USD * 1e9;
};

const openAiTierFor = (price: TOpenAiModelPrice, serviceTier: string | undefined) => {
  switch (serviceTier) {
    case undefined:
    case "auto":
    case "default":
      return price.standard;
    case "flex":
      return price.flex;
    // OpenAI renamed Priority processing to Fast mode.
    case "priority":
    case "fast":
      return price.fast;
    default:
      return undefined;
  }
};

// OpenAI's usage doesn't count web searches, so their per-search fee is never in the estimate; the UI and docs say so.
const estimateOpenAiNanoUsd = (call: TPricedLlmCall, price: TOpenAiModelPrice): number | null => {
  const tier = openAiTierFor(price, call.serviceTier);
  if (!tier) return null;

  const rates = call.promptBand === AgentVaultLlmPromptBand.Over272k && tier.long ? tier.long : tier.short;
  // A model without caching never reports cached tokens; if one does, it costs what any input token costs.
  const cachedRate = rates.cachedInput ?? rates.input;
  const write30mRate = price.billsCacheWrites ? rates.input * OPENAI_CACHE_WRITE_30M_MULTIPLIER : rates.input;
  const write12hRate = price.billsCacheWrites ? rates.input * OPENAI_CACHE_WRITE_12H_MULTIPLIER : rates.input;

  return (
    nanoUsd(call.inputTokens + call.cacheWrite5mInputTokens + call.cacheWrite1hInputTokens, rates.input) +
    nanoUsd(call.cacheReadInputTokens, cachedRate) +
    nanoUsd(call.cacheWrite30mInputTokens, write30mRate) +
    nanoUsd(call.cacheWrite12hInputTokens, write12hRate) +
    nanoUsd(call.outputTokens, rates.output)
  );
};

// The model name comes from the provider's response, so a name like "constructor" must not reach the prototype.
const priceFor = <T>(table: Record<string, T>, model: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(table, model) ? table[model] : undefined;

// Null when the model, or the speed, service tier or region it ran with, has no list price here.
export const estimateLlmCallCostNanoUsd = (call: TPricedLlmCall): number | null => {
  if (!call.model || !(Object.values(AgentVaultLlmPromptBand) as string[]).includes(call.promptBand)) return null;
  const model = normalizeLlmModelId(call.model);

  let estimate: number | null = null;
  if (call.provider === AgentVaultLlmProvider.Anthropic) {
    const price = priceFor(ANTHROPIC_PRICES, model);
    estimate = price ? estimateAnthropicNanoUsd(call, price) : null;
  } else if (call.provider === AgentVaultLlmProvider.OpenAi) {
    const price = priceFor(OPENAI_PRICES, model);
    estimate = price ? estimateOpenAiNanoUsd(call, price) : null;
  }

  return estimate === null ? null : Math.round(estimate);
};
