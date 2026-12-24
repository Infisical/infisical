import type { TAuditLogs } from "@app/db/schemas";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import type { TMetadataMatcher } from "../../ce/services/dependencies";
import type {
  TAuditLogActorCount,
  TAuditLogBatches,
  TAuditLogDateActorCount,
  TAuditLogPage,
  TAuditLogRead,
  TAuditLogReader,
  TAuditLogStore,
  TAuditLogStores,
  TAuditLogView,
  TProjectAuditLogEventCountQuery
} from "../services/dependencies";

type TMetadata = Record<string, unknown>;

const has = (metadata: TMetadata, key: string) => Object.hasOwn(metadata, key);

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const fieldOf = (item: unknown, field: string) =>
  item && typeof item === "object" ? (item as TMetadata)[field] : undefined;

const matches = (matcher: TMetadataMatcher, metadata: TMetadata): boolean => {
  switch (matcher.kind) {
    case "value":
      if (
        matcher.withoutKeys?.length &&
        (!has(metadata, matcher.key) || matcher.withoutKeys.some((key) => has(metadata, key)))
      ) {
        return false;
      }
      return has(metadata, matcher.key) && matcher.values.includes(String(metadata[matcher.key]));
    case "list":
      return asArray(metadata[matcher.key]).some((value) => matcher.values.includes(value as string));
    case "objectList":
      return asArray(metadata[matcher.key]).some((item) =>
        matcher.values.includes(fieldOf(item, matcher.field) as string)
      );
    case "caseInsensitiveValue":
      return String(metadata[matcher.key] ?? "").toLowerCase() === matcher.value;
    case "caseInsensitiveObjectList":
      return asArray(metadata[matcher.key]).some(
        (item) => String(fieldOf(item, matcher.field) ?? "").toLowerCase() === matcher.value
      );
    case "withoutKeys":
      return matcher.keys.every((key) => !has(metadata, key));
    default:
      return false;
  }
};

const isSubset = (subset: TMetadata, metadata: TMetadata) =>
  Object.entries(subset).every(([key, value]) => metadata[key] === value);

const toView = ({ updatedAt: _updatedAt, ...row }: TAuditLogs): TAuditLogView => row;

// Holds rows by id, so a retried batch doesn't duplicate them, like the Postgres store. Reads evaluate the filter in
// code; the SQL each store compiles is covered by its own tests.
export class InMemoryAuditLogStore implements TAuditLogStore, TAuditLogReader {
  readonly backend = "postgres" as const;

  private rowsById = new Map<string, TAuditLogs>();

  get rows(): TAuditLogs[] {
    return [...this.rowsById.values()];
  }

  async insertBatch(rows: TAuditLogs[]): Promise<void> {
    rows.forEach((row) => {
      if (!this.rowsById.has(row.id)) this.rowsById.set(row.id, row);
    });
  }

  async find(read: TAuditLogRead, page: TAuditLogPage): Promise<TAuditLogView[]> {
    return this.matching(read)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(page.offset, page.offset + page.limit)
      .map(toView);
  }

  async countMatches(read: TAuditLogRead, limit: number): Promise<number> {
    return Math.min(this.matching(read).length, limit);
  }

  openBatches(read: TAuditLogRead): TAuditLogBatches {
    let cursor: TAuditLogs | null = null;
    return {
      next: async (limit) => {
        const after = cursor;
        const batch = this.matching(read)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
          .filter(
            (row) =>
              !after ||
              row.createdAt < after.createdAt ||
              (row.createdAt.getTime() === after.createdAt.getTime() && row.id < after.id)
          )
          .slice(0, limit);
        cursor = batch.at(-1) ?? cursor;
        return batch.map(toView);
      }
    };
  }

  async countProjectEventsByDateAndActor(query: TProjectAuditLogEventCountQuery): Promise<TAuditLogDateActorCount[]> {
    const counts = new Map<string, TAuditLogDateActorCount>();
    this.projectEvents(query).forEach((row) => {
      const date = row.createdAt.toISOString().slice(0, 10);
      const key = JSON.stringify([date, row.actor, row.actorMetadata]);
      const entry = counts.get(key) ?? { date, actor: row.actor, actorMetadata: row.actorMetadata, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    });
    return [...counts.values()];
  }

  async countProjectEventsByAuthMethod(query: TProjectAuditLogEventCountQuery): Promise<TAuditLogActorCount[]> {
    const counts = new Map<string, TAuditLogActorCount>();
    this.projectEvents(query).forEach((row) => {
      const key = JSON.stringify([row.actor, row.actorMetadata]);
      const entry = counts.get(key) ?? { actor: row.actor, actorMetadata: row.actorMetadata, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    });
    return [...counts.values()];
  }

  async deleteExpired(before: Date, limit: number): Promise<number> {
    const expired = this.rows
      .filter((row) => row.expiresAt && row.expiresAt < before && row.createdAt < before)
      .slice(0, limit);
    expired.forEach((row) => this.rowsById.delete(row.id));
    return expired.length;
  }

  async getApproximateRowCount(): Promise<number> {
    return this.rowsById.size;
  }

  snapshot() {
    return new Map(this.rowsById);
  }

  restore(snapshot: unknown) {
    this.rowsById = new Map(snapshot as Map<string, TAuditLogs>);
  }

  private projectEvents(query: TProjectAuditLogEventCountQuery) {
    return this.rows.filter(
      (row) =>
        row.orgId === query.orgId &&
        row.projectId === query.projectId &&
        query.eventTypes.includes(row.eventType as (typeof query.eventTypes)[number]) &&
        row.createdAt >= new Date(query.startDate) &&
        row.createdAt < new Date(query.endDate)
    );
  }

  private matching({ filter, scopes }: TAuditLogRead): TAuditLogs[] {
    const { actorMetadataMatch: actorMatch, secretFilters } = filter;
    return this.rows.filter((row) => {
      const metadata = (row.eventMetadata ?? {}) as TMetadata;
      const actorMetadata = (row.actorMetadata ?? {}) as TMetadata;
      if (row.orgId !== filter.orgId) return false;
      if (row.createdAt < new Date(filter.startDate) || row.createdAt >= new Date(filter.endDate)) return false;
      if (filter.projectId && row.projectId !== filter.projectId) return false;
      if (filter.userAgentType && row.userAgentType !== filter.userAgentType) return false;
      if (!scopes.every((scope) => scope.anyOf.some((matcher) => matches(matcher, metadata)))) return false;
      if (actorMatch && actorMetadata[actorMatch.key] !== actorMatch.value) return false;
      if (filter.eventMetadata && !isSubset(filter.eventMetadata, metadata)) return false;
      if (secretFilters) {
        const { secretKey, ...location } = secretFilters;
        if (!isSubset(location, metadata)) return false;
        if (
          secretKey &&
          metadata.secretKey !== secretKey &&
          !asArray(metadata.secrets).some((secret) => fieldOf(secret, "secretKey") === secretKey)
        ) {
          return false;
        }
      }
      if (filter.actorType && row.actor !== filter.actorType) return false;
      if (filter.eventTypes && !(filter.eventTypes as string[]).includes(row.eventType)) return false;
      if (filter.excludedEventTypes && (filter.excludedEventTypes as string[]).includes(row.eventType)) return false;
      return true;
    });
  }
}

export const buildInMemoryAuditLogTransactions = () => {
  const auditLogStore = new InMemoryAuditLogStore();
  const transactionRunner = new InMemoryTransactionRunner<TAuditLogStores>(auditLogStore, (locks) => ({
    auditLogStore,
    locks
  }));
  return { auditLogStore, transactionRunner };
};
