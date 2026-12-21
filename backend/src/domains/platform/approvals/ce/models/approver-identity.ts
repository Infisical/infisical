import { ApproverType } from "./enums";

// Read group membership from the primary: a lagging replica can still count someone removed from an approver group.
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
