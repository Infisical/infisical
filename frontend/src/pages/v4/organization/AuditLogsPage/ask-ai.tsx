import { useEffect, useRef, useState } from "react";
import { type DateRange } from "react-day-picker";
import { useSlashShortcut } from "@infisical/cipher/lib/slash-shortcut";
import { type FilterBarField, type FilterBarFilter } from "@infisical/cipher/patterns/filter-bar";
import { QueryInput } from "@infisical/cipher/patterns/query-input";

import type { TGeneratedAuditLogFilter } from "@app/hooks/api/auditLogs/types";

import { failed, warned } from "../../access/toast";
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

const MAX_QUESTION_LENGTH = 500;

export type AskAi = {
  projectId?: string;
  refining: boolean;
  currentFilters: { property: string; value: string }[];
  timezone: string;
  onAnswer: (answer: TGeneratedAuditLogFilter) => void;
};

export const AuditLogSearch = ({
  fields,
  filters,
  warnings,
  searchKey,
  slashShortcut,
  ai,
  onFilters
}: {
  fields: FilterBarField[];
  filters: FilterBarFilter[];
  warnings: Record<string, string>;
  searchKey: string;
  slashShortcut: boolean;
  // Left out where the AI can't answer, which leaves field:value terms only
  ai?: AskAi;
  onFilters: (filters: FilterBarFilter[]) => void;
}) => {
  // null means AI is off; undefined while loading or when the member can't read settings, and then the server says
  const { data: config } = useV4Adapter("orgSettings").useAiConfig();
  const generate = useV4Adapter("auditLogs").useGenerateFilter();
  const [pending, setPending] = useState(false);
  // Each handled entry clears the field, even when it leaves the filters as they were
  const [round, setRound] = useState(0);
  // An answer to a question that was replaced or cancelled while it ran is dropped
  const asked = useRef<string | null>(null);
  const canAsk = Boolean(ai) && config !== null;
  const input = useRef<HTMLTextAreaElement>(null);
  const refocus = useRef(false);
  // The field keeps focus after a search applies, and its suggestions would cover the new filters and rows until it's used again
  const [resting, setResting] = useState(false);
  useSlashShortcut(input, { enabled: slashShortcut, onTrigger: () => input.current?.focus() });

  const cancel = () => {
    asked.current = null;
    setPending(false);
  };

  const clear = () => {
    refocus.current = document.activeElement === input.current;
    setResting(true);
    // The field remounts without reporting that its search ended, which would leave the Actor list narrowed
    fields.forEach((field) => {
      if ("onSearch" in field) field.onSearch?.("");
    });
    setRound((current) => current + 1);
  };

  useEffect(() => {
    if (refocus.current) input.current?.focus();
    refocus.current = false;
  }, [round]);

  // A change to the search while the AI answers cancels the question, so its answer can't replace the newer search
  useEffect(() => {
    asked.current = null;
    setPending(false);
  }, [searchKey]);

  const addFilters = (added: FilterBarFilter[]) => {
    clear();
    onFilters([
      ...filters.filter(({ field }) => !added.some((filter) => filter.field === field)),
      ...added
    ]);
  };

  const ask = async (prompt: string) => {
    if (!ai || !prompt) return;
    if (prompt.length > MAX_QUESTION_LENGTH) {
      warned(
        "That question is too long",
        `Shorten it to ${MAX_QUESTION_LENGTH} characters or fewer.`
      );
      return;
    }
    asked.current = prompt;
    setPending(true);
    try {
      const answer = await generate.mutateAsync({
        prompt,
        projectId: ai.projectId,
        timezone: ai.timezone,
        currentFilters: ai.currentFilters
      });
      if (asked.current !== prompt) return;
      ai.onAnswer(answer);
      clear();
    } catch (error) {
      if (asked.current === prompt) failed("Couldn't ask AI", error);
    } finally {
      if (asked.current === prompt) cancel();
    }
  };

  let placeholder = "Filter with field:value, such as event:get-secrets";
  if (canAsk) placeholder = "event:get-secrets, or ask a question";
  if (canAsk && ai?.refining) placeholder = "Add a filter, or refine the search";

  return (
    <div
      role="presentation"
      onChange={() => pending && cancel()}
      onBlur={() => setResting(false)}
      onPointerDown={() => setResting(false)}
      onKeyDownCapture={(event) => {
        if (event.key !== "Escape") setResting(false);
        else if (pending) cancel();
      }}
    >
      <QueryInput
        key={round}
        ref={input}
        label={canAsk ? "Search audit logs or ask AI" : "Search audit logs"}
        fields={resting ? [] : fields}
        value={[]}
        onChange={addFilters}
        warnings={warnings}
        placeholder={placeholder}
        pending={pending}
        onText={canAsk ? ask : undefined}
      />
    </div>
  );
};
