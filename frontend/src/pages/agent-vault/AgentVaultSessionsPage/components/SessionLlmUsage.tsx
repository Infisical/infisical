import { Fragment } from "react";
import { ArrowDownIcon, ArrowUpIcon, InfoIcon, SparklesIcon } from "lucide-react";
import { twMerge } from "tailwind-merge";

import { ServiceIcon } from "@app/components/agent-vault/ServiceIconStack";
import { ScrollableContent, Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import {
  TAgentVaultSessionLlmUsage,
  TAgentVaultSessionLogLlmDetail
} from "@app/hooks/api/agentVault/types";

import {
  ESTIMATED_COST_NOTE,
  formatEstimatedCostUsd,
  formatTokenCount,
  hasLlmEstimate,
  llmEstimateExclusions,
  llmProviderHost,
  llmProviderLabel,
  llmUnknownUsageMessage,
  OPENAI_WEB_SEARCH_NOTE
} from "./llmUsage.utils";
import { SessionAccessHoverCard } from "./SessionAccessHoverCard";

// Backticks in the messages mark code, such as the OpenAI option that makes a stream report its usage.
export const CodeText = ({ text }: { text: string }) => (
  <>
    {text.split("`").map((part, index) =>
      index % 2 === 1 ? (
        // oxlint-disable-next-line react/no-array-index-key
        <code key={index} className="rounded-sm bg-container px-1 font-mono text-[0.9em]">
          {part}
        </code>
      ) : (
        // oxlint-disable-next-line react/no-array-index-key
        <Fragment key={index}>{part}</Fragment>
      )
    )}
  </>
);

export const EstimatedCostHint = ({ className }: { className?: string }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <button
        type="button"
        aria-label="About the estimated cost"
        className={twMerge(
          "flex shrink-0 rounded-sm text-muted outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
          className
        )}
      >
        <InfoIcon className="size-3.5" />
      </button>
    </TooltipTrigger>
    <TooltipContent className="max-w-sm">{ESTIMATED_COST_NOTE}</TooltipContent>
  </Tooltip>
);

const TokenDirection = ({
  direction,
  tokens
}: {
  direction: "input" | "output";
  tokens: number;
}) => {
  const Icon = direction === "input" ? ArrowUpIcon : ArrowDownIcon;
  const label = direction === "input" ? "Input tokens" : "Output tokens";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex items-center gap-0.5 tabular-nums">
          <Icon aria-label={label} className="size-3 shrink-0" />
          {formatTokenCount(tokens)}
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
};

const TokenSummary = ({
  usage
}: {
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheWriteInputTokens: number;
  };
}) => (
  <span className="inline-flex flex-wrap items-center gap-x-2">
    <TokenDirection direction="input" tokens={usage.inputTokens} />
    <TokenDirection direction="output" tokens={usage.outputTokens} />
    {usage.cacheReadInputTokens > 0 && (
      <span className="tabular-nums">
        {formatTokenCount(usage.cacheReadInputTokens)} cache read
      </span>
    )}
    {usage.cacheWriteInputTokens > 0 && (
      <span className="tabular-nums">
        {formatTokenCount(usage.cacheWriteInputTokens)} cache write
      </span>
    )}
  </span>
);

const ProviderMark = ({ provider }: { provider: string }) => {
  const host = llmProviderHost(provider);
  if (!host) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" aria-label={llmProviderLabel(provider)} className="flex shrink-0">
          <ServiceIcon hostPattern={host} className="size-5" />
        </span>
      </TooltipTrigger>
      <TooltipContent>{llmProviderLabel(provider)}</TooltipContent>
    </Tooltip>
  );
};

const UnknownUsageList = ({ usage }: { usage: TAgentVaultSessionLlmUsage }) => (
  <ul className="flex flex-col gap-2">
    {usage.unknown.map((entry) => (
      <li key={`${entry.provider}-${entry.reason}`} className="flex flex-col gap-0.5">
        <span className="text-xs text-label">
          {llmProviderLabel(entry.provider)}:{" "}
          {entry.requests === 1 ? "1 request" : `${entry.requests.toLocaleString()} requests`}
        </span>
        <span className="text-sm">
          <CodeText text={llmUnknownUsageMessage(entry.reason)} />
        </span>
      </li>
    ))}
  </ul>
);

const ModelBreakdown = ({ usage }: { usage: TAgentVaultSessionLlmUsage }) => {
  const exclusions = llmEstimateExclusions(usage);
  return (
    <div className="flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-3">
      <div className="flex flex-col gap-0.5 border-b border-border pb-3">
        <span className="text-xs text-label">Tokens</span>
        <span className="text-sm">
          <TokenSummary usage={usage} />
        </span>
        {exclusions && <span className="text-xs text-muted">{exclusions}</span>}
      </div>
      {/* A hover card portals out of the open sheet, whose scroll lock would otherwise swallow the wheel. */}
      {(usage.models.length > 0 || usage.unknown.length > 0) && (
        <ScrollableContent
          aria-label="Usage per model"
          edgeBehavior="fade"
          outline={false}
          maxHeight="18rem"
          className="overscroll-contain"
          contentClassName="flex flex-col gap-3"
          onWheel={(event) => event.stopPropagation()}
        >
          {usage.models.length > 0 && (
            <ul className="flex flex-col gap-2.5">
              {usage.models.map((model) => (
                <li
                  key={`${model.provider}-${model.model ?? ""}`}
                  className="flex flex-col gap-0.5 text-sm"
                >
                  <span className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2">
                      <ProviderMark provider={model.provider} />
                      <span className="truncate">{model.model ?? "Other models"}</span>
                    </span>
                    <span className="shrink-0 tabular-nums">
                      {formatEstimatedCostUsd(model.estimatedCostUsd)}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted">
                    {/* A model that only ran an earlier iteration, such as a declined attempt, answered none. */}
                    {model.requests > 0 && (
                      <>
                        <span>
                          {model.requests === 1
                            ? "1 request"
                            : `${model.requests.toLocaleString()} requests`}
                        </span>
                        <span aria-hidden>·</span>
                      </>
                    )}
                    <TokenSummary usage={model} />
                    {model.webSearchRequests > 0 && (
                      <>
                        <span aria-hidden>·</span>
                        <span>{model.webSearchRequests.toLocaleString()} web searches</span>
                      </>
                    )}
                  </span>
                  {model.unpricedRequests > 0 && (
                    <span className="text-xs text-warning">
                      {model.unpricedRequests === model.requests
                        ? "No list price for this model, or for how it ran (speed, service tier or region)"
                        : `No list price for how ${model.unpricedRequests.toLocaleString()} of these requests ran (speed, service tier or region)`}
                      , so {model.unpricedRequests === 1 ? "it isn't" : "they aren't"} in the
                      estimate.
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {usage.unknown.length > 0 && (
            <div
              className={twMerge(
                "flex flex-col gap-2",
                usage.models.length > 0 && "border-t border-border pt-3"
              )}
            >
              <p className="text-xs text-label">Not counted</p>
              <UnknownUsageList usage={usage} />
            </div>
          )}
        </ScrollableContent>
      )}
      <p className="border-t border-border pt-3 text-xs text-muted">
        {ESTIMATED_COST_NOTE}
        {usage.models.some((model) => model.provider === "openai") && ` ${OPENAI_WEB_SEARCH_NOTE}`}
      </p>
    </div>
  );
};

// $0.00 would read as free when every request was left out, so say there is nothing to estimate.
const EstimatedCostValue = ({ usage }: { usage: TAgentVaultSessionLlmUsage }) =>
  hasLlmEstimate(usage) ? (
    <span className="tabular-nums">{formatEstimatedCostUsd(usage.estimatedCostUsd)}</span>
  ) : (
    <span className="text-muted">No estimate</span>
  );

const dottedTrigger =
  "shrink-0 rounded-sm text-muted outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50";

/**
 * The sheet's Estimated Cost row, one field so it sits under Requests: the total, how many requests it leaves out, and
 * the tokens per model behind a hover card.
 */
export const SessionLlmCostDetail = ({ usage }: { usage: TAgentVaultSessionLlmUsage }) => {
  const excluded = usage.unknownRequests + usage.unpricedRequests;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <SessionAccessHoverCard content={<ModelBreakdown usage={usage} />}>
        <button
          type="button"
          className={twMerge(dottedTrigger, "flex min-w-0 items-baseline gap-1.5 text-foreground")}
        >
          <span className="underline decoration-dotted underline-offset-2">
            <EstimatedCostValue usage={usage} />
          </span>
          {excluded > 0 && (
            <span className="truncate text-muted">({excluded.toLocaleString()} excluded)</span>
          )}
        </button>
      </SessionAccessHoverCard>
      <EstimatedCostHint />
    </span>
  );
};

const callQualifiers = (call: { speed?: string; serviceTier?: string; inferenceGeo?: string }) =>
  [
    call.speed && call.speed !== "standard" && `${call.speed} mode`,
    call.serviceTier &&
      !["standard", "default", "auto"].includes(call.serviceTier) &&
      `${call.serviceTier} tier`,
    call.inferenceGeo && call.inferenceGeo !== "global" && `${call.inferenceGeo} inference`
  ].filter(Boolean);

const callTokens = (call: NonNullable<TAgentVaultSessionLogLlmDetail["calls"]>[number]) => ({
  inputTokens: call.inputTokens,
  outputTokens: call.outputTokens,
  cacheReadInputTokens: call.cacheReadInputTokens,
  cacheWriteInputTokens:
    call.cacheWrite5mInputTokens +
    call.cacheWrite1hInputTokens +
    call.cacheWrite30mInputTokens +
    call.cacheWrite12hInputTokens
});

// Laid out like a model in the Estimated Cost card: one entry per model that ran, usually one.
const LlmUsageCard = ({ llm }: { llm: TAgentVaultSessionLogLlmDetail }) => {
  if (llm.unknownReason || !llm.calls?.length) {
    return (
      <div className="flex w-max max-w-[min(20rem,calc(100vw-2rem))] flex-col gap-0.5">
        <span className="text-xs text-label">Usage unknown</span>
        <span className="text-sm">
          <CodeText text={llmUnknownUsageMessage(llm.unknownReason ?? "")} />
        </span>
      </div>
    );
  }

  return (
    <div className="flex w-max max-w-[min(20rem,calc(100vw-2rem))] flex-col">
      <ul className="flex flex-col gap-2.5">
        {llm.calls.map((call, index) => {
          const details = [
            ...callQualifiers(call),
            call.webSearchRequests > 0 && `${call.webSearchRequests.toLocaleString()} web searches`
          ].filter((detail): detail is string => Boolean(detail));
          return (
            // oxlint-disable-next-line react/no-array-index-key
            <li key={index} className="flex flex-col gap-0.5 text-sm">
              <span className="flex min-w-0 items-center gap-2">
                <ProviderMark provider={llm.provider} />
                <span className="truncate">{call.model ?? "Unknown model"}</span>
              </span>
              <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted">
                <TokenSummary usage={callTokens(call)} />
                {details.map((detail) => (
                  <Fragment key={detail}>
                    <span aria-hidden>·</span>
                    <span>{detail}</span>
                  </Fragment>
                ))}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
};

/**
 * A session log row's request path for an LLM request: a sparkle after the path marks it, and hovering the path shows
 * the request's tokens per model, or why they weren't counted.
 */
export const SessionLogLlmRequest = ({
  path,
  llm
}: {
  path: string;
  llm: TAgentVaultSessionLogLlmDetail;
}) => (
  <SessionAccessHoverCard content={<LlmUsageCard llm={llm} />}>
    <button
      type="button"
      className="flex w-fit max-w-full min-w-0 items-center gap-1.5 rounded-sm text-left outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <span className="truncate">{path}</span>
      <SparklesIcon aria-label="LLM request" className="size-3 shrink-0 text-muted" />
    </button>
  </SessionAccessHoverCard>
);
