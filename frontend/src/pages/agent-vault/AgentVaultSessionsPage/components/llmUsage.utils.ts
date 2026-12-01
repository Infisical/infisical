import { AgentVaultLlmUnknownUsageReason } from "@app/hooks/api/agentVault";
import {
  TAgentVaultSessionLlmUsage,
  TAgentVaultSessionLogLlmDetail
} from "@app/hooks/api/agentVault/types";

export const ESTIMATED_COST_NOTE =
  "Estimated at list API prices. Negotiated discounts and credits are not included. For a Claude Pro or Max subscription, this is what the same usage would cost on the API, not what the subscription costs.";

// "other" is where a session puts models and reasons past its row limit.
const LLM_PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  other: "Other"
};

// The provider comes from the proxy, so a name like "__proto__" must not reach the prototype.
export const llmProviderLabel = (provider: string) =>
  Object.prototype.hasOwnProperty.call(LLM_PROVIDER_LABELS, provider)
    ? LLM_PROVIDER_LABELS[provider]
    : provider;

// One sentence per reason; a reason this frontend doesn't know yet still gets a true one.
export const llmUnknownUsageMessage = (reason: string) => {
  switch (reason) {
    case AgentVaultLlmUnknownUsageReason.StreamWithoutUsage:
      return "OpenAI didn't report usage for this stream. Set `stream_options.include_usage` to `true` in the agent's OpenAI client to count it.";
    case AgentVaultLlmUnknownUsageReason.Incomplete:
      return "The response ended before the provider reported usage.";
    case AgentVaultLlmUnknownUsageReason.Compressed:
      return "The response was compressed in a format the proxy can't read.";
    case AgentVaultLlmUnknownUsageReason.Unrecognized:
      return "The response didn't include usage in a format the proxy recognizes.";
    default:
      return "The proxy couldn't read this request's usage.";
  }
};

const plural = (count: number, one: string, many: string) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

// What the estimate leaves out, or null when it covers every LLM request.
export const llmEstimateExclusions = (
  usage: Pick<TAgentVaultSessionLlmUsage, "unknownRequests" | "unpricedRequests">
) => {
  const parts = [
    usage.unknownRequests > 0 &&
      plural(usage.unknownRequests, "request with unknown usage", "requests with unknown usage"),
    usage.unpricedRequests > 0 &&
      plural(usage.unpricedRequests, "request with no list price", "requests with no list price")
  ].filter(Boolean);
  return parts.length ? `Excludes ${parts.join(" and ")}.` : null;
};

// False when every LLM request was left out of the estimate, so there is no cost to show.
export const hasLlmEstimate = (
  usage: Pick<TAgentVaultSessionLlmUsage, "requests" | "unknownRequests" | "unpricedRequests">
) => usage.requests > usage.unknownRequests + usage.unpricedRequests;

export const formatEstimatedCostUsd = (usd: number) => {
  if (usd === 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const compactNumber = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1
});

export const formatTokenCount = (tokens: number) => compactNumber.format(tokens);

export const sessionLogLlmTotals = (llm: TAgentVaultSessionLogLlmDetail) =>
  (llm.calls ?? []).reduce(
    (totals, call) => ({
      inputTokens: totals.inputTokens + call.inputTokens,
      outputTokens: totals.outputTokens + call.outputTokens,
      cacheReadInputTokens: totals.cacheReadInputTokens + call.cacheReadInputTokens,
      cacheWriteInputTokens:
        totals.cacheWriteInputTokens + call.cacheWrite5mInputTokens + call.cacheWrite1hInputTokens,
      webSearchRequests: totals.webSearchRequests + call.webSearchRequests
    }),
    {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      webSearchRequests: 0
    }
  );
