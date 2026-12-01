import { Fragment, MouseEvent } from "react";
import { InfoIcon, SparklesIcon } from "lucide-react";
import { twMerge } from "tailwind-merge";

import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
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
  llmProviderLabel,
  llmUnknownUsageMessage,
  sessionLogLlmTotals
} from "./llmUsage.utils";
import { SessionAccessHoverCard } from "./SessionAccessHoverCard";

// Rows open the session sheet on click, so a hint inside one must not.
const stopRowClick = (event: MouseEvent) => event.stopPropagation();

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
        onClick={stopRowClick}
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

const tokenSummary = (usage: {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
}) =>
  [
    `${formatTokenCount(usage.inputTokens)} in`,
    `${formatTokenCount(usage.outputTokens)} out`,
    usage.cacheReadInputTokens > 0 && `${formatTokenCount(usage.cacheReadInputTokens)} cache read`,
    usage.cacheWriteInputTokens > 0 &&
      `${formatTokenCount(usage.cacheWriteInputTokens)} cache write`
  ]
    .filter(Boolean)
    .join(" · ");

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
        <span className="text-sm">{tokenSummary(usage)}</span>
        {exclusions && <span className="text-xs text-muted">{exclusions}</span>}
      </div>
      <ul className="flex flex-col gap-2.5">
        {usage.models.map((model) => (
          <li
            key={`${model.provider}-${model.model ?? ""}`}
            className="flex flex-col gap-0.5 text-sm"
          >
            <span className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate">
                {model.model ?? "Unnamed model"}{" "}
                <span className="text-xs text-muted">{llmProviderLabel(model.provider)}</span>
              </span>
              <span className="shrink-0 tabular-nums">
                {formatEstimatedCostUsd(model.estimatedCostUsd)}
              </span>
            </span>
            <span className="text-xs text-muted">
              {model.requests === 1 ? "1 request" : `${model.requests.toLocaleString()} requests`} ·{" "}
              {tokenSummary(model)}
              {model.webSearchRequests > 0 &&
                ` · ${model.webSearchRequests.toLocaleString()} web searches`}
            </span>
            {model.unpricedRequests > 0 && (
              <span className="text-xs text-warning">
                {model.unpricedRequests === model.requests
                  ? "No list price for this model, or for the speed, service tier or region it ran with"
                  : `No list price for the speed, service tier or region ${model.unpricedRequests.toLocaleString()} of these requests ran with`}
                , so {model.unpricedRequests === 1 ? "it isn't" : "they aren't"} in the estimate.
              </span>
            )}
          </li>
        ))}
      </ul>
      {usage.unknown.length > 0 && (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <p className="text-xs text-label">Not counted</p>
          <UnknownUsageList usage={usage} />
        </div>
      )}
      <p className="border-t border-border pt-3 text-xs text-muted">{ESTIMATED_COST_NOTE}</p>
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

/** The sessions table's Estimated Cost cell. */
export const SessionLlmCostCell = ({ usage }: { usage: TAgentVaultSessionLlmUsage | null }) => {
  if (!usage) return null;
  const exclusions = llmEstimateExclusions(usage);
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <EstimatedCostValue usage={usage} />
      {exclusions && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={exclusions}
              onClick={stopRowClick}
              className={twMerge(dottedTrigger, "flex")}
            >
              <InfoIcon className="size-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent className="max-w-sm">
            {exclusions} Open the session to see why.
          </TooltipContent>
        </Tooltip>
      )}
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

/** A session log row's LLM request: its model and tokens, or why they weren't counted. */
export const SessionLogLlmUsage = ({ llm }: { llm: TAgentVaultSessionLogLlmDetail }) => {
  if (llm.unknownReason || !llm.calls?.length) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted">
            <SparklesIcon className="size-3" />
            Usage unknown
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-sm">
          <CodeText text={llmUnknownUsageMessage(llm.unknownReason ?? "")} />
        </TooltipContent>
      </Tooltip>
    );
  }

  const totals = sessionLogLlmTotals(llm);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex shrink-0 items-center gap-1 text-xs whitespace-nowrap text-muted">
          <SparklesIcon className="size-3 shrink-0" />
          <span className="truncate">
            {formatTokenCount(
              totals.inputTokens +
                totals.cacheReadInputTokens +
                totals.cacheWriteInputTokens +
                totals.outputTokens
            )}{" "}
            tokens
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm">
        <div className="flex flex-col gap-2 text-xs">
          {llm.calls.map((call, index) => {
            const qualifiers = callQualifiers(call);
            return (
              // oxlint-disable-next-line react/no-array-index-key
              <div key={index} className="flex flex-col gap-0.5">
                <span className="font-medium">
                  {llm.calls && llm.calls.length > 1 && index < llm.calls.length - 1
                    ? `${call.model} (declined, then fell back)`
                    : call.model}
                  {qualifiers.length > 0 && (
                    <span className="font-normal text-muted"> · {qualifiers.join(" · ")}</span>
                  )}
                </span>
                <span>
                  Input {call.inputTokens.toLocaleString()} · Output{" "}
                  {call.outputTokens.toLocaleString()}
                </span>
                {(call.cacheReadInputTokens > 0 ||
                  call.cacheWrite5mInputTokens + call.cacheWrite1hInputTokens > 0) && (
                  <span>
                    Cache read {call.cacheReadInputTokens.toLocaleString()} · Cache write{" "}
                    {(call.cacheWrite5mInputTokens + call.cacheWrite1hInputTokens).toLocaleString()}
                  </span>
                )}
                {call.webSearchRequests > 0 && (
                  <span>Web searches {call.webSearchRequests.toLocaleString()}</span>
                )}
              </div>
            );
          })}
          <span className="text-muted">
            {llmProviderLabel(llm.provider)} reported these counts
            {llm.streamed ? " at the end of its stream" : ""}.
          </span>
        </div>
      </TooltipContent>
    </Tooltip>
  );
};
