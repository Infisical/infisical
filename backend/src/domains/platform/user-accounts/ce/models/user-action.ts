import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";

export type TUserActionRecord = {
  id: string;
  userId: string;
  action: string;
  createdAt: Date;
  updatedAt: Date;
};

// The column is varchar(255).
const MAX_ACTION_LENGTH = 255;

// An onboarding milestone the user has passed, recorded once per action name.
export class UserAction {
  private constructor(
    private readonly id: string,
    private readonly userId: string,
    private readonly action: string,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  static create({ userId, action }: { userId: string; action: string }): UserAction {
    if (action.length > MAX_ACTION_LENGTH) {
      throw new RuleViolationError({ message: `Action must be at most ${MAX_ACTION_LENGTH} characters` });
    }
    const now = new Date();
    return new UserAction(randomUUID(), userId, action, now, now);
  }

  static restore({ id, userId, action, createdAt, updatedAt }: TUserActionRecord): UserAction {
    return new UserAction(id, userId, action, asDate(createdAt), asDate(updatedAt));
  }

  toJSON(): TUserActionRecord {
    return {
      id: this.id,
      userId: this.userId,
      action: this.action,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
