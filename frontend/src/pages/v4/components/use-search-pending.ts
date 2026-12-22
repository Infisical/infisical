import { useEffect, useState } from "react";

/**
 * `results` is true while the list shows the previous rows for a new search, filter, sort or page;
 * background refetches never use placeholder data, so they don't count. `search` narrows it to the
 * case where the search text is what changed, for the field's own progress.
 */
export const useSearchPending = (appliedSearch: string, placeholder?: boolean) => {
  const [settled, setSettled] = useState(appliedSearch);
  if (!placeholder && settled !== appliedSearch) setSettled(appliedSearch);
  const results = Boolean(placeholder);
  return { search: results && appliedSearch !== settled, results };
};

export const useAppliedSearch = (value: string, delay = 300) => {
  const [applied, setApplied] = useState(value);
  if (!value && applied) setApplied("");
  useEffect(() => {
    if (!value) return undefined;
    const timer = window.setTimeout(() => setApplied(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return value ? applied : "";
};
