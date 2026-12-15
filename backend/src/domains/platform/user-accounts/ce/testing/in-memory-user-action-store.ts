import { TUserActionRecord, UserAction } from "../models/user-action";
import { TUserActionStore } from "../services/dependencies";

export class InMemoryUserActionStore implements TUserActionStore {
  private rows: TUserActionRecord[] = [];

  async find({ userId, action }: { userId: string; action: string }): Promise<UserAction | null> {
    const row = this.rows.find((candidate) => candidate.userId === userId && candidate.action === action);
    return row ? UserAction.restore(row) : null;
  }

  async insert(userAction: UserAction): Promise<UserAction> {
    const row = userAction.toJSON();
    this.rows.push(row);
    return UserAction.restore(row);
  }

  count(): number {
    return this.rows.length;
  }

  snapshot(): unknown {
    return [...this.rows];
  }

  restore(snapshot: unknown): void {
    this.rows = [...(snapshot as TUserActionRecord[])];
  }
}
