import { TApproverRecord } from "./approver";
import { ReviewOutcomeKind } from "./enums";

export class ReviewOutcome {
  private constructor(
    readonly kind: ReviewOutcomeKind,
    private readonly nextApprovers: readonly TApproverRecord[]
  ) {}

  static recorded(): ReviewOutcome {
    return new ReviewOutcome(ReviewOutcomeKind.Recorded, []);
  }

  static stepAdvanced(nextApprovers: TApproverRecord[]): ReviewOutcome {
    return new ReviewOutcome(ReviewOutcomeKind.StepAdvanced, nextApprovers);
  }

  static approved(): ReviewOutcome {
    return new ReviewOutcome(ReviewOutcomeKind.Approved, []);
  }

  static rejected(): ReviewOutcome {
    return new ReviewOutcome(ReviewOutcomeKind.Rejected, []);
  }

  get completesRequest(): boolean {
    return this.kind === ReviewOutcomeKind.Approved;
  }

  get approversToNotify(): TApproverRecord[] {
    return this.nextApprovers.map((approver) => ({ ...approver }));
  }
}
