import { RuleViolationError } from "@app/domains/lib/errors";

import { Approver, TApproverRecord } from "./approver";
import { StepShortfallKind } from "./enums";

export type TStepShortfall =
  | { kind: StepShortfallKind.NoApprovers }
  | { kind: StepShortfallKind.TooFewApprovers; requiredApprovals: number; approverCount: number };

export type TPolicyStepRecord = {
  name: string | null;
  requiredApprovals: number;
  // Null on rows written before the column had a default.
  notifyApprovers: boolean | null;
  approvers: TApproverRecord[];
};

// One step of a policy: who may approve it and how many approvals it needs. A request copies the steps when it is
// raised, so later policy edits never change a request in flight.
export class PolicyStep {
  private constructor(
    readonly name: string | null,
    readonly requiredApprovals: number,
    readonly notifyApprovers: boolean | null,
    private readonly stepApprovers: readonly Approver[]
  ) {}

  static restore(record: TPolicyStepRecord): PolicyStep {
    return new PolicyStep(
      record.name,
      record.requiredApprovals,
      record.notifyApprovers,
      record.approvers.map((approver) => Approver.restore(approver))
    );
  }

  // Whether this many distinct approvers can ever reach the required approvals.
  static shortfall({
    requiredApprovals,
    approverCount
  }: {
    requiredApprovals: number;
    approverCount: number;
  }): TStepShortfall | null {
    if (approverCount === 0) return { kind: StepShortfallKind.NoApprovers };
    if (requiredApprovals > approverCount) {
      return { kind: StepShortfallKind.TooFewApprovers, requiredApprovals, approverCount };
    }
    return null;
  }

  static formatApproverCount(count: number): string {
    return `${count} approver${count === 1 ? "" : "s"}`;
  }

  // A group's members can change after the policy is saved, so a step with a group isn't counted here. Only
  // certificate revocation and deletion count it again when a request is raised.
  static assertCanComplete(steps: readonly { requiredApprovals: number; approvers: readonly TApproverRecord[] }[]) {
    steps.forEach(({ requiredApprovals, approvers }, index) => {
      if (approvers.some((approver) => Approver.restore(approver).isGroup)) return;

      const shortfall = PolicyStep.shortfall({ requiredApprovals, approverCount: Approver.distinctCount(approvers) });
      if (shortfall?.kind === StepShortfallKind.NoApprovers) {
        throw new RuleViolationError({
          message: `Step ${index + 1} has no approvers. Add at least one approver to the step.`
        });
      }
      if (shortfall?.kind === StepShortfallKind.TooFewApprovers) {
        throw new RuleViolationError({
          message: `Step ${index + 1} requires ${shortfall.requiredApprovals} approvals but only has ${PolicyStep.formatApproverCount(shortfall.approverCount)}. Add approvers to the step or lower its required approvals.`
        });
      }
    });
  }

  get approvers(): TApproverRecord[] {
    return this.stepApprovers.map((approver) => approver.toJSON());
  }

  get hasApprovers(): boolean {
    return this.stepApprovers.length > 0;
  }

  toJSON(): TPolicyStepRecord {
    return {
      name: this.name,
      requiredApprovals: this.requiredApprovals,
      notifyApprovers: this.notifyApprovers,
      approvers: this.approvers
    };
  }
}
