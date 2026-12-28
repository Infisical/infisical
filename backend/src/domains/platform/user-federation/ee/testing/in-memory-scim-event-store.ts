import { TScimEvents } from "@app/db/schemas";

import { ScimEvent } from "../models/scim-event";
import { TScimEventStore } from "../services/dependencies";

export class InMemoryScimEventStore implements TScimEventStore {
  private rows: TScimEvents[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  async insert(event: ScimEvent): Promise<ScimEvent> {
    const createdAt = new Date(this.now());
    const row = { ...event.toJSON(), createdAt, updatedAt: createdAt };
    this.rows.push(row);
    return ScimEvent.restore(row);
  }

  async listSince({
    orgId,
    since,
    limit,
    offset
  }: {
    orgId: string;
    since: Date;
    limit: number;
    offset: number;
  }): Promise<ScimEvent[]> {
    const now = this.now();
    return this.rows
      .filter((row) => row.orgId === orgId && row.createdAt >= since && row.createdAt.getTime() <= now)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(offset, offset + limit)
      .map((row) => ScimEvent.restore(row));
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TScimEvents[]).map((row) => ({ ...row }));
  }
}
