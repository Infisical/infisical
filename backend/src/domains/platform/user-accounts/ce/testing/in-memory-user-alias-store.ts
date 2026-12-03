import { randomUUID } from "node:crypto";

import { TUserAliasStore } from "../services/dependencies";

export class InMemoryUserAliasStore implements TUserAliasStore {
  private aliases: { id: string; userId: string }[] = [];

  add(userId: string): void {
    this.aliases.push({ id: randomUUID(), userId });
  }

  count(userId: string): number {
    return this.aliases.filter((alias) => alias.userId === userId).length;
  }

  async deleteByUserId(userId: string): Promise<void> {
    this.aliases = this.aliases.filter((alias) => alias.userId !== userId);
  }

  snapshot(): unknown {
    return [...this.aliases];
  }

  restore(snapshot: unknown): void {
    this.aliases = [...(snapshot as { id: string; userId: string }[])];
  }
}
