import { randomUUID } from "node:crypto";

import { DelegatedApprovalPolicyType } from "./delegated-enums";

export type TDelegatedApprovalPolicyRecord = {
  id: string;
  policyId: string;
  type: DelegatedApprovalPolicyType;
  connectionId: string;
  createdAt: Date;
  updatedAt: Date;
};

// An approval policy whose requests a delegated approval system (ServiceNow) reviews instead of Infisical
// approvers. Stored in delegated_approval_policies, one row per approval policy.
export class DelegatedApprovalPolicy {
  private constructor(
    readonly id: string,
    readonly policyId: string,
    private currentType: DelegatedApprovalPolicyType,
    private currentConnectionId: string,
    readonly createdAt: Date,
    readonly updatedAt: Date
  ) {}

  static create(input: { policyId: string; type: DelegatedApprovalPolicyType; connectionId: string }) {
    const now = new Date();
    return new DelegatedApprovalPolicy(randomUUID(), input.policyId, input.type, input.connectionId, now, now);
  }

  static restore(record: TDelegatedApprovalPolicyRecord) {
    return new DelegatedApprovalPolicy(
      record.id,
      record.policyId,
      record.type,
      record.connectionId,
      record.createdAt,
      record.updatedAt
    );
  }

  get type(): DelegatedApprovalPolicyType {
    return this.currentType;
  }

  get connectionId(): string {
    return this.currentConnectionId;
  }

  // Points the policy at another system or connection; an omitted field keeps its value. False when nothing changed,
  // so an unchanged update writes nothing.
  retarget(change: { type?: DelegatedApprovalPolicyType; connectionId?: string }): boolean {
    const type = change.type ?? this.currentType;
    const connectionId = change.connectionId ?? this.currentConnectionId;
    if (type === this.currentType && connectionId === this.currentConnectionId) return false;
    this.currentType = type;
    this.currentConnectionId = connectionId;
    return true;
  }

  toJSON(): TDelegatedApprovalPolicyRecord {
    return {
      id: this.id,
      policyId: this.policyId,
      type: this.currentType,
      connectionId: this.currentConnectionId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
