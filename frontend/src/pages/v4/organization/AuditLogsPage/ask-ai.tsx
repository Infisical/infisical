import { useEffect, useRef, useState } from "react";
import { type DateRange } from "react-day-picker";
import { type FilterBarFilter } from "@infisical/cipher/patterns/filter-bar";
import { Button } from "@infisical/cipher/ui/button";
import { Input } from "@infisical/cipher/ui/input";

import type { TGeneratedAuditLogFilter } from "@app/hooks/api/auditLogs/types";

import { failed } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { AUDIT_LOG_RANGE_PRESETS } from "./date-range-presets";

export const aiFilters = (
  { filter, refinesCurrentSearch }: TGeneratedAuditLogFilter,
  current: FilterBarFilter[],
  // Filters the question was asked in, such as a project, which a new question keeps because its answer depends on them
  scopeFields: string[] = []
): FilterBarFilter[] => {
  const answer: [string, (string | null)[]][] = [
    ["event", filter.eventType],
    ["actor", [filter.actorType]],
    ["actor_id", [filter.actor && `${filter.actorType}:${filter.actor}`]],
    ["source", [filter.userAgentType]],
    ["environment", [filter.environment]],
    ["secret_path", [filter.secretPath]],
    ["secret_key", [filter.secretKey]],
    ["certificate", [filter.certificate]]
  ];
  // A refined search keeps every current filter the AI can't set, such as event class or project
  const kept = current.filter(({ field }) =>
    refinesCurrentSearch ? !answer.some(([key]) => key === field) : scopeFields.includes(field)
  );
  return [
    ...kept,
    ...answer.flatMap(([field, values]) => {
      const set = values.filter((value): value is string => Boolean(value));
      return set.length ? [{ field, values: set }] : [];
    })
  ];
};

export const aiRange = ({
  filter,
  relativeTimeRange
}: TGeneratedAuditLogFilter): { range: string; custom?: DateRange } | null => {
  if (!filter.startDate || !filter.endDate) return null;
  const preset = AUDIT_LOG_RANGE_PRESETS.find(({ value }) => value === relativeTimeRange);
  if (preset) return { range: preset.value };
  const from = new Date(filter.startDate);
  const to = new Date(filter.endDate);
  if (!relativeTimeRange) return { range: "custom", custom: { from, to } };
  // A window that ends now ends when it's applied, not when the answer was written
  const now = Date.now();
  return {
    range: "custom",
    custom: { from: new Date(now - (to.getTime() - from.getTime())), to: new Date(now) }
  };
};

export const AskAiInput = ({
  projectId,
  searchKey,
  refining,
  currentFilters,
  timezone,
  onAnswer
}: {
  projectId?: string;
  searchKey: string;
  refining: boolean;
  currentFilters: { property: string; value: string }[];
  timezone: string;
  onAnswer: (answer: TGeneratedAuditLogFilter) => void;
}) => {
  // null means AI is off; undefined while loading or when the member can't read settings, and then the server says
  const { data: config } = useV4Adapter("orgSettings").useAiConfig();
  const generate = useV4Adapter("auditLogs").useGenerateFilter();
  const [question, setQuestion] = useState("");
  const [pending, setPending] = useState(false);
  // An answer to a question that was edited or cancelled while it ran is dropped
  const asked = useRef<string | null>(null);
  const off = config === null;

  // A change to the search while the AI answers cancels the question, so its answer can't replace the newer search
  useEffect(() => {
    asked.current = null;
    setPending(false);
  }, [searchKey]);

  const cancel = () => {
    asked.current = null;
    setPending(false);
  };

  const ask = async () => {
    const prompt = question.trim();
    if (!prompt || pending) return;
    asked.current = prompt;
    setPending(true);
    try {
      const answer = await generate.mutateAsync({ prompt, projectId, timezone, currentFilters });
      if (asked.current !== prompt) return;
      onAnswer(answer);
      setQuestion("");
    } catch (error) {
      if (asked.current === prompt) failed("Couldn't ask AI", error);
    } finally {
      if (asked.current === prompt) cancel();
    }
  };

  let placeholder = "Who fetched secrets from a production environment in the last 30 days?";
  if (refining) placeholder = "Refine the search, or ask something new";
  if (off) placeholder = "To ask AI, turn on AI features in Organization Settings";

  return (
    <Input
      icon="sparkles"
      aria-label="Ask AI"
      slashShortcut
      maxLength={500}
      value={question}
      placeholder={placeholder}
      placeholderShort="Ask AI"
      disabledReason={
        off ? "An admin can turn on AI features in Organization Settings." : undefined
      }
      onChange={(event) => {
        setQuestion(event.target.value);
        if (pending) cancel();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          ask();
        }
        if (event.key === "Escape" && pending) cancel();
      }}
      trailing={
        off ? undefined : (
          <Button
            variant="ghost"
            size="icon-xs"
            iconOnly
            icon="arrow-right"
            loading={pending}
            disabledReason={question.trim() ? undefined : "Type a question first"}
            onClick={ask}
          >
            Ask AI
          </Button>
        )
      }
    />
  );
};
