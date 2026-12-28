import type { TCertificatePolicy } from "./types";

// The list endpoint's search: name or description, case-insensitive substring.
export const policyMatchesSearch = (
  policy: Pick<TCertificatePolicy, "name" | "description">,
  search: string
) => {
  const term = search.toLowerCase();
  return (
    policy.name.toLowerCase().includes(term) ||
    Boolean(policy.description?.toLowerCase().includes(term))
  );
};
