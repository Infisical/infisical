import { Fragment, type ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Code } from "@infisical/cipher/ui/code";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@infisical/cipher/ui/hover-card";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, InlineItem, Stack } from "@infisical/cipher/ui/layout";
import { Separator } from "@infisical/cipher/ui/separator";
import { Meta, SmallText, StatusText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

import type {
  TAgentVaultSessionLlmUsage,
  TAgentVaultSessionLogLlmCall,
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
} from "@app/pages/agent-vault/AgentVaultSessionsPage/components/llmUsage.utils";

import { ServiceIcon } from "../resources/shared";

const CodeText = ({ text }: { text: string }) => (
  <>
    {text
      .split("`")
      .map((part, index) =>
        index % 2 === 1 ? (
          <Code key={`code-${part}`}>{part}</Code>
        ) : (
          <Fragment key={`text-${part}`}>{part}</Fragment>
        )
      )}
  </>
);

type TTokens = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
};

const TokenSummary = ({ usage, children }: { usage: TTokens; children?: ReactNode }) => (
  <Inline gap={8} align="center">
    <Meta mono={false}>{`${formatTokenCount(usage.inputTokens)} in`}</Meta>
    <Meta mono={false}>{`${formatTokenCount(usage.outputTokens)} out`}</Meta>
    {usage.cacheReadInputTokens > 0 && (
      <Meta mono={false}>{`${formatTokenCount(usage.cacheReadInputTokens)} cache read`}</Meta>
    )}
    {usage.cacheWriteInputTokens > 0 && (
      <Meta mono={false}>{`${formatTokenCount(usage.cacheWriteInputTokens)} cache write`}</Meta>
    )}
    {children}
  </Inline>
);

const ProviderMark = ({ provider }: { provider: string }) => {
  const host = llmProviderHost(provider);
  if (!host) return null;
  return (
    <Tooltip content={llmProviderLabel(provider)}>
      <InlineItem shrink={false} role="img" aria-label={llmProviderLabel(provider)}>
        <ServiceIcon hostPattern={host} />
      </InlineItem>
    </Tooltip>
  );
};

const plural = (count: number, one: string, many: string) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

const ModelBreakdown = ({ usage }: { usage: TAgentVaultSessionLlmUsage }) => {
  const exclusions = llmEstimateExclusions(usage);
  return (
    <Stack gap={12}>
      <Stack gap={4}>
        <SmallText muted>Tokens</SmallText>
        <TokenSummary usage={usage} />
        {exclusions && <Meta mono={false}>{exclusions}</Meta>}
      </Stack>
      {usage.models.length > 0 && (
        <>
          <Separator />
          <Stack gap={12} role="list" aria-label="Usage per model">
            {usage.models.map((model) => (
              <Stack key={`${model.provider}-${model.model ?? ""}`} gap={4} role="listitem">
                <Inline gap={12} align="center" justify="between" wrap={false}>
                  <InlineItem>
                    <Inline gap={8} align="center" wrap={false}>
                      <ProviderMark provider={model.provider} />
                      <InlineItem truncate>{model.model ?? "Other models"}</InlineItem>
                    </Inline>
                  </InlineItem>
                  <InlineItem shrink={false}>
                    {formatEstimatedCostUsd(model.estimatedCostUsd)}
                  </InlineItem>
                </Inline>
                <TokenSummary usage={model}>
                  {model.requests > 0 && (
                    <Meta mono={false}>{plural(model.requests, "request", "requests")}</Meta>
                  )}
                  {model.webSearchRequests > 0 && (
                    <Meta mono={false}>
                      {plural(model.webSearchRequests, "web search", "web searches")}
                    </Meta>
                  )}
                </TokenSummary>
                {model.unpricedCalls > 0 && (
                  <StatusText tone="warn" size="sm">
                    {model.unpricedCalls === model.calls
                      ? "No list price for this model, or for how it ran (speed, service tier or region), so its cost isn't in the estimate."
                      : "No list price for how some of these calls ran (speed, service tier or region), so their cost isn't in the estimate."}
                  </StatusText>
                )}
              </Stack>
            ))}
          </Stack>
        </>
      )}
      {usage.unknown.length > 0 && (
        <>
          <Separator />
          <Stack gap={8}>
            <SmallText muted>Not counted</SmallText>
            {usage.unknown.map((entry) => (
              <Stack key={`${entry.provider}-${entry.reason}`} gap={2}>
                <Meta mono={false}>
                  {`${llmProviderLabel(entry.provider)}: ${plural(entry.requests, "request", "requests")}`}
                </Meta>
                <SmallText>
                  <CodeText text={llmUnknownUsageMessage(entry.reason)} />
                </SmallText>
              </Stack>
            ))}
          </Stack>
        </>
      )}
      <Separator />
      <SmallText muted>
        {ESTIMATED_COST_NOTE}
        {usage.models.some((model) => model.provider === "openai") && ` ${OPENAI_WEB_SEARCH_NOTE}`}
      </SmallText>
    </Stack>
  );
};

export const SessionLlmCostDetail = ({ usage }: { usage: TAgentVaultSessionLlmUsage }) => {
  const excluded = usage.unknownRequests + usage.unpricedRequests;
  const cost = hasLlmEstimate(usage)
    ? formatEstimatedCostUsd(usage.estimatedCostUsd)
    : "No estimate";
  return (
    <HoverCard openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>
        <Button variant="link" underline="dotted">
          {excluded > 0 ? `${cost} (${excluded.toLocaleString()} excluded)` : cost}
        </Button>
      </HoverCardTrigger>
      <HoverCardContent align="start" width="sm">
        <ModelBreakdown usage={usage} />
      </HoverCardContent>
    </HoverCard>
  );
};

const callQualifiers = (call: TAgentVaultSessionLogLlmCall) =>
  [
    call.speed && call.speed !== "standard" && `${call.speed} mode`,
    call.serviceTier &&
      !["standard", "default", "auto"].includes(call.serviceTier) &&
      `${call.serviceTier} tier`,
    call.inferenceGeo && call.inferenceGeo !== "global" && `${call.inferenceGeo} inference`,
    call.webSearchRequests > 0 && plural(call.webSearchRequests, "web search", "web searches")
  ].filter((detail): detail is string => Boolean(detail));

const callTokens = (call: TAgentVaultSessionLogLlmCall): TTokens => ({
  inputTokens: call.inputTokens,
  outputTokens: call.outputTokens,
  cacheReadInputTokens: call.cacheReadInputTokens,
  cacheWriteInputTokens:
    call.cacheWrite5mInputTokens +
    call.cacheWrite1hInputTokens +
    call.cacheWrite30mInputTokens +
    call.cacheWrite12hInputTokens
});

const LlmUsageCard = ({ llm }: { llm: TAgentVaultSessionLogLlmDetail }) => {
  if (llm.unknownReason || !llm.calls?.length)
    return (
      <Stack gap={4}>
        <SmallText muted>Usage unknown</SmallText>
        <SmallText>
          <CodeText text={llmUnknownUsageMessage(llm.unknownReason ?? "")} />
        </SmallText>
      </Stack>
    );
  return (
    <Stack gap={12} role="list" aria-label="Usage per model">
      {llm.calls.map((call, index) => (
        <Stack key={`${call.model}-${String(index)}`} gap={4} role="listitem">
          <Inline gap={8} align="center" wrap={false}>
            <ProviderMark provider={llm.provider} />
            <InlineItem truncate>{call.model || "Unknown model"}</InlineItem>
          </Inline>
          <TokenSummary usage={callTokens(call)}>
            {callQualifiers(call).map((detail) => (
              <Meta key={detail} mono={false}>
                {detail}
              </Meta>
            ))}
          </TokenSummary>
        </Stack>
      ))}
    </Stack>
  );
};

export const SessionLogLlmRequest = ({
  path,
  llm
}: {
  path: string;
  llm: TAgentVaultSessionLogLlmDetail;
}) => (
  <HoverCard openDelay={150} closeDelay={100}>
    <HoverCardTrigger asChild>
      <Inline gap={4} align="center" wrap={false} tabIndex={0}>
        <InlineItem truncate>{path}</InlineItem>
        <InlineItem shrink={false}>
          <Icon name="sparkles" label="LLM request" />
        </InlineItem>
      </Inline>
    </HoverCardTrigger>
    <HoverCardContent align="start" width="sm">
      <LlmUsageCard llm={llm} />
    </HoverCardContent>
  </HoverCard>
);
