// Hard ceiling on a match count. Past this the caller gets the cap and `truncated`,
// which is what a page counter shows as "10,000+".
export const AUDIT_LOG_MATCH_COUNT_CAP = 10_000;

export type TAuditLogMatchCount = {
  count: number;
  truncated: boolean;
};

// `matched` is how many rows a query stopped at, one past the cap when the window is larger.
export const toCappedMatchCount = (matched: number): TAuditLogMatchCount => {
  if (matched > AUDIT_LOG_MATCH_COUNT_CAP) {
    return { count: AUDIT_LOG_MATCH_COUNT_CAP, truncated: true };
  }
  return { count: matched, truncated: false };
};
