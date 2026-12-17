import { ApproverType } from "./enums";

// The user deciding, with the groups they belong to in the request's org. Group membership is what makes a group
// approver count, so callers read it from the primary: a replica that hasn't seen a removal answers wrong.
export class ApproverIdentity {
  private constructor(
    readonly userId: string,
    private readonly groupIds: ReadonlySet<string>
  ) {}

  static of(userId: string, groupIds: Iterable<string>): ApproverIdentity {
    return new ApproverIdentity(userId, new Set(groupIds));
  }

  isNamedIn(approvers: readonly { type: ApproverType | string; id: string }[]): boolean {
    return approvers.some(
      (approver) =>
        (approver.type === ApproverType.User && approver.id === this.userId) ||
        (approver.type === ApproverType.Group && this.groupIds.has(approver.id))
    );
  }

  belongsTo(groupId: string): boolean {
    return this.groupIds.has(groupId);
  }

  get groups(): Set<string> {
    return new Set(this.groupIds);
  }
}
