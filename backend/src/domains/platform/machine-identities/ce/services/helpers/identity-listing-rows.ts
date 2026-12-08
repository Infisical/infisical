import { RuleViolationError } from "@app/domains/lib/errors";
import { TIdentityMembershipRoleKey, TIdentityRoleFilterColumn } from "@app/domains/platform/access-control/ce/module";
import { matchesSearchCondition } from "@app/lib/search-resource/match";
import { TSearchResourceOperator } from "@app/lib/search-resource/search";
import { OrderByDirection } from "@app/lib/types";

import { TIdentitySearchFilter, TPage } from "../dependencies";

type TSearchTerms = { name?: TSearchResourceOperator; role?: TSearchResourceOperator };

export type TIdentitySearch = {
  referencesRole: boolean;
  // The top-level role condition. Every role row that passes the search passes it, so Access Control can filter by it.
  requiredRole?: TSearchResourceOperator;
  matches(name: string, role: TIdentityMembershipRoleKey | null): boolean;
};

const termsOf = (filter: Record<string, unknown>): TSearchTerms => {
  const terms: TSearchTerms = {};
  Object.entries(filter).forEach(([key, value]) => {
    if (key !== "name" && key !== "role") throw new RuleViolationError({ message: `Invalid ${key} provided` });
    if (value !== undefined) terms[key] = value as TSearchResourceOperator;
  });
  return terms;
};

// Evaluated per role row, as the SQL these listings replaced filtered joined rows: the top-level terms and one $or
// branch must hold on the same role row. A branch without terms adds no condition.
export const compileIdentitySearch = (
  searchFilter: TIdentitySearchFilter | undefined,
  roleColumns: TIdentityRoleFilterColumn[]
): TIdentitySearch => {
  const { $or, ...top } = (searchFilter ?? {}) as Record<string, unknown> & { $or?: Record<string, unknown>[] };
  const required = termsOf(top);
  const anyOf = ($or ?? []).map(termsOf).filter((terms) => Object.keys(terms).length > 0);
  const holds = (terms: TSearchTerms, name: string, role: TIdentityMembershipRoleKey | null) =>
    (terms.name === undefined || matchesSearchCondition([name], terms.name)) &&
    (terms.role === undefined ||
      (role !== null &&
        matchesSearchCondition(
          roleColumns.map((column) => role[column]),
          terms.role
        )));
  return {
    referencesRole: required.role !== undefined || anyOf.some((terms) => terms.role !== undefined),
    requiredRole: required.role,
    matches: (name, role) =>
      holds(required, name, role) && (anyOf.length === 0 || anyOf.some((terms) => holds(terms, name, role)))
  };
};

// The role rows a membership passes the search with, or null when it fails. A search without role terms passes or
// fails the membership whole and keeps its rows.
export const passingRoles = (
  search: TIdentitySearch,
  name: string,
  roles: TIdentityMembershipRoleKey[]
): TIdentityMembershipRoleKey[] | null => {
  if (!search.referencesRole) return search.matches(name, null) ? roles : null;
  const passing = roles.filter((role) => search.matches(name, role));
  return passing.length ? passing : null;
};

// Code point order. Postgres sorts the same under the default image's collation (Alpine's en_US.utf8), and uuids sort
// as their lowercase text does.
export const compareText = (a: string, b: string) => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

export const roleSortKey = (roles: TIdentityMembershipRoleKey[]): string | null =>
  roles.reduce<string | null>((lowest, role) => {
    const key = role.customRoleSlug ?? role.role;
    return lowest === null || key < lowest ? key : lowest;
  }, null);

// Nulls last in either direction, then the membership id ascending, so pages never overlap.
export const sortByKey = <T extends { id: string }>(
  rows: T[],
  keyOf: (row: T) => string | number | null,
  direction: OrderByDirection = OrderByDirection.ASC
): T[] => {
  const sign = direction === OrderByDirection.DESC ? -1 : 1;
  return rows
    .map((row) => ({ row, key: keyOf(row) }))
    .sort((a, b) => {
      if (a.key !== b.key) {
        if (a.key === null) return 1;
        if (b.key === null) return -1;
        if (a.key < b.key) return -sign;
        if (a.key > b.key) return sign;
      }
      return compareText(a.row.id, b.row.id);
    })
    .map(({ row }) => row);
};

export const pageOf = <T>(rows: T[], { limit, offset }: TPage): T[] => {
  const start = offset ?? 0;
  return rows.slice(start, limit ? start + limit : undefined);
};
