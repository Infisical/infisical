import { RuleViolationError } from "@app/domains/lib/errors";

import { ApproverType } from "./enums";

export type TApproverRecord = { type: ApproverType; id: string };

// A user or a group named on a policy step, a request step or a policy's bypass list. Stored as one row with
// exactly one of userId or groupId set.
export class Approver {
  private constructor(
    readonly type: ApproverType,
    readonly id: string
  ) {}

  static user(id: string): Approver {
    return new Approver(ApproverType.User, id);
  }

  static group(id: string): Approver {
    return new Approver(ApproverType.Group, id);
  }

  static restore(record: TApproverRecord): Approver {
    return new Approver(record.type, record.id);
  }

  static fromColumns(row: { userId?: string | null; groupId?: string | null }): Approver {
    if (row.userId) return Approver.user(row.userId);
    if (row.groupId) return Approver.group(row.groupId);
    throw new RuleViolationError({ message: "An approver row names neither a user nor a group" });
  }

  static distinctCount(approvers: readonly TApproverRecord[]): number {
    return new Set(approvers.map((approver) => Approver.restore(approver).key)).size;
  }

  get key(): string {
    return `${this.type}:${this.id}`;
  }

  get isGroup(): boolean {
    return this.type === ApproverType.Group;
  }

  toColumns(): { userId: string | null; groupId: string | null } {
    return this.type === ApproverType.User ? { userId: this.id, groupId: null } : { userId: null, groupId: this.id };
  }

  toJSON(): TApproverRecord {
    return { type: this.type, id: this.id };
  }
}
