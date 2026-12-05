import { randomUUID } from "node:crypto";

import { TUserActions } from "@app/db/schemas";

import { TUserActionStore } from "../services/dependencies";

export class InMemoryUserActionStore implements TUserActionStore {
  private rows: TUserActions[] = [];

  async find({ userId, action }: { userId: string; action: string }): Promise<TUserActions | null> {
    const row = this.rows.find((candidate) => candidate.userId === userId && candidate.action === action);
    return row ? { ...row } : null;
  }

  async insert({ userId, action }: { userId: string; action: string }): Promise<TUserActions> {
    const now = new Date();
    const row = { id: randomUUID(), userId, action, createdAt: now, updatedAt: now };
    this.rows.push(row);
    return { ...row };
  }

  count(): number {
    return this.rows.length;
  }

  snapshot(): unknown {
    return [...this.rows];
  }

  restore(snapshot: unknown): void {
    this.rows = [...(snapshot as TUserActions[])];
  }
}
