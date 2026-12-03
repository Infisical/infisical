import { z } from "zod";

import { AGENT_VAULT } from "@app/lib/api-docs";
import { logger } from "@app/lib/logger";

import { AGENT_VAULT_SESSION_LOG_MAX_CHUNK_RECORDS } from "../agent-vault-session-log/agent-vault-session-log-constants";

export const AGENT_VAULT_LLM_USAGE_MAX_CALL_ENTRIES = 500;
export const AGENT_VAULT_LLM_USAGE_MAX_UNKNOWN_ENTRIES = 16;

// Far above what a chunk's requests could use. Sums past what a JS number holds exactly are capped when stored
// (AGENT_VAULT_LLM_USAGE_MAX_COUNTER), so an oversized entry can't break a session's later writes.
const MAX_TOKENS_PER_ENTRY = 1_000_000_000_000;
const MAX_WEB_SEARCHES_PER_ENTRY = 1_000_000;

const LlmModelSchema = z
  .string()
  .regex(/^[A-Za-z0-9._:/@-]{1,128}$/, "Must be a model name the provider reported")
  .describe(AGENT_VAULT.SESSION_LOGS.llmModel);

// Plain bounded strings rather than enums: a newer CLI may report a provider, band or reason this server doesn't know
// yet, and the service treats those as unpriced rather than refusing the chunk.
const LlmQualifierSchema = z.string().regex(/^[a-z0-9_-]{1,32}$/);

const TokenCountSchema = z.number().int().min(0).max(MAX_TOKENS_PER_ENTRY);

const RequestCountSchema = z.number().int().min(1).max(AGENT_VAULT_SESSION_LOG_MAX_CHUNK_RECORDS);

// A request counts once, under the model that answered it, so a model that only ran an earlier iteration (a declined
// attempt before a fallback, say) carries tokens and no requests.
const CallRequestCountSchema = z.number().int().min(0).max(AGENT_VAULT_SESSION_LOG_MAX_CHUNK_RECORDS);

// Invalid usage is dropped, never a refused chunk: the chunk is the customer's session log, and losing it over a count
// would cost far more than the count.
export const AgentVaultSessionLogLlmUsageSchema = z
  .object({
    calls: z
      .object({
        provider: LlmQualifierSchema.describe(AGENT_VAULT.SESSION_LOGS.llmProvider),
        model: LlmModelSchema.optional(),
        speed: LlmQualifierSchema.optional().describe(AGENT_VAULT.SESSION_LOGS.llmSpeed),
        serviceTier: LlmQualifierSchema.optional().describe(AGENT_VAULT.SESSION_LOGS.llmServiceTier),
        inferenceGeo: LlmQualifierSchema.optional().describe(AGENT_VAULT.SESSION_LOGS.llmInferenceGeo),
        promptBand: LlmQualifierSchema.describe(AGENT_VAULT.SESSION_LOGS.llmPromptBand),
        requests: CallRequestCountSchema.describe(AGENT_VAULT.SESSION_LOGS.llmRequests),
        calls: RequestCountSchema.optional().describe(AGENT_VAULT.SESSION_LOGS.llmCallCount),
        inputTokens: TokenCountSchema.describe(AGENT_VAULT.SESSION_LOGS.llmInputTokens),
        outputTokens: TokenCountSchema.describe(AGENT_VAULT.SESSION_LOGS.llmOutputTokens),
        cacheReadInputTokens: TokenCountSchema.describe(AGENT_VAULT.SESSION_LOGS.llmCacheReadInputTokens),
        cacheWrite5mInputTokens: TokenCountSchema.describe(AGENT_VAULT.SESSION_LOGS.llmCacheWrite5mInputTokens),
        cacheWrite1hInputTokens: TokenCountSchema.describe(AGENT_VAULT.SESSION_LOGS.llmCacheWrite1hInputTokens),
        cacheWrite30mInputTokens: TokenCountSchema.default(0).describe(
          AGENT_VAULT.SESSION_LOGS.llmCacheWrite30mInputTokens
        ),
        cacheWrite12hInputTokens: TokenCountSchema.default(0).describe(
          AGENT_VAULT.SESSION_LOGS.llmCacheWrite12hInputTokens
        ),
        webSearchRequests: z
          .number()
          .int()
          .min(0)
          .max(MAX_WEB_SEARCHES_PER_ENTRY)
          .describe(AGENT_VAULT.SESSION_LOGS.llmWebSearchRequests)
      })
      .array()
      .max(AGENT_VAULT_LLM_USAGE_MAX_CALL_ENTRIES)
      .describe(AGENT_VAULT.SESSION_LOGS.llmCalls),
    unknown: z
      .object({
        provider: LlmQualifierSchema.describe(AGENT_VAULT.SESSION_LOGS.llmProvider),
        reason: LlmQualifierSchema.describe(AGENT_VAULT.SESSION_LOGS.llmUnknownReason),
        requests: RequestCountSchema.describe(AGENT_VAULT.SESSION_LOGS.llmRequests)
      })
      .array()
      .max(AGENT_VAULT_LLM_USAGE_MAX_UNKNOWN_ENTRIES)
      .describe(AGENT_VAULT.SESSION_LOGS.llmUnknown)
  })
  .optional()
  .catch(({ error }) => {
    logger.warn(
      { issues: error.issues.slice(0, 5) },
      "agentVaultLlmUsage: dropped a chunk's LLM usage that failed validation"
    );
    return undefined;
  })
  .describe(AGENT_VAULT.SESSION_LOGS.llmUsage);

export type TAgentVaultSessionLogLlmUsage = NonNullable<z.infer<typeof AgentVaultSessionLogLlmUsageSchema>>;

export const AgentVaultSessionLlmUsageViewSchema = z
  .object({
    estimatedCostUsd: z.number().describe(AGENT_VAULT.SESSION.llmEstimatedCostUsd),
    requests: z.number().describe(AGENT_VAULT.SESSION.llmRequests),
    inputTokens: z.number().describe(AGENT_VAULT.SESSION.llmInputTokens),
    outputTokens: z.number().describe(AGENT_VAULT.SESSION.llmOutputTokens),
    cacheReadInputTokens: z.number().describe(AGENT_VAULT.SESSION.llmCacheReadInputTokens),
    cacheWriteInputTokens: z.number().describe(AGENT_VAULT.SESSION.llmCacheWriteInputTokens),
    unpricedRequests: z.number().describe(AGENT_VAULT.SESSION.llmUnpricedRequests),
    unknownRequests: z.number().describe(AGENT_VAULT.SESSION.llmUnknownRequests),
    models: z
      .object({
        provider: z.string().describe(AGENT_VAULT.SESSION.llmProvider),
        model: z.string().nullable().describe(AGENT_VAULT.SESSION.llmModel),
        requests: z.number().describe(AGENT_VAULT.SESSION.llmRequests),
        inputTokens: z.number().describe(AGENT_VAULT.SESSION.llmInputTokens),
        outputTokens: z.number().describe(AGENT_VAULT.SESSION.llmOutputTokens),
        cacheReadInputTokens: z.number().describe(AGENT_VAULT.SESSION.llmCacheReadInputTokens),
        cacheWriteInputTokens: z.number().describe(AGENT_VAULT.SESSION.llmCacheWriteInputTokens),
        webSearchRequests: z.number().describe(AGENT_VAULT.SESSION.llmWebSearchRequests),
        estimatedCostUsd: z.number().describe(AGENT_VAULT.SESSION.llmModelEstimatedCostUsd),
        unpricedRequests: z.number().describe(AGENT_VAULT.SESSION.llmUnpricedRequests),
        calls: z.number().describe(AGENT_VAULT.SESSION.llmCalls),
        unpricedCalls: z.number().describe(AGENT_VAULT.SESSION.llmUnpricedCalls)
      })
      .array()
      .describe(AGENT_VAULT.SESSION.llmModels),
    unknown: z
      .object({
        provider: z.string().describe(AGENT_VAULT.SESSION.llmProvider),
        reason: z.string().describe(AGENT_VAULT.SESSION.llmUnknownReason),
        requests: z.number().describe(AGENT_VAULT.SESSION.llmRequests)
      })
      .array()
      .describe(AGENT_VAULT.SESSION.llmUnknown)
  })
  .describe(AGENT_VAULT.SESSION.llmUsage);

export type TAgentVaultSessionLlmUsageView = z.infer<typeof AgentVaultSessionLlmUsageViewSchema>;
