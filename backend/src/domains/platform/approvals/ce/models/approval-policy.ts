import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { ms } from "@app/lib/ms";

import { Approver, TApproverRecord } from "./approver";
import { ApproverIdentity } from "./approver-identity";
import { EnforcementLevel } from "./enums";
import { PolicyStep, TPolicyStepRecord } from "./policy-step";

// Conditions and constraints are stored in a versioned envelope; their shape belongs to the policy type.
export type TPolicyEnvelope<K extends "conditions" | "constraints"> = { version: number } & Record<K, unknown>;

export type TApprovalPolicyRecord = {
  id: string;
  projectId: string;
  organizationId: string;
  type: string;
  name: string;
  isActive: boolean | null;
  maxRequestTtl: string | null;
  conditions: TPolicyEnvelope<"conditions">;
  constraints: TPolicyEnvelope<"constraints">;
  bypassForMachineIdentities: boolean;
  enforcementLevel: EnforcementLevel;
  scopeType: string | null;
  scopeId: string | null;
  createdAt: Date;
  updatedAt: Date;
  // approval_policy_steps and approval_policy_step_approvers, in step order.
  steps: TPolicyStepRecord[];
  // approval_policy_bypassers.
  bypassers: TApproverRecord[];
};

export type TCreateApprovalPolicyInput = {
  projectId: string;
  organizationId: string;
  type: string;
  name: string;
  maxRequestTtl?: string | null;
  conditions: unknown;
  constraints: unknown;
  steps: TPolicyStepRecord[];
  bypassers?: TApproverRecord[];
  bypassForMachineIdentities?: boolean;
  enforcementLevel?: EnforcementLevel;
  scopeType: string | null;
  scopeId: string | null;
};

const CURRENT_ENVELOPE_VERSION = 1;

export type TPolicyChanges = { row: boolean; steps: boolean; bypassers: boolean };

// What an edit sets. A field left out keeps its stored value.
export type TPolicyEdit = {
  name?: string;
  maxRequestTtl?: string | null;
  conditions?: unknown;
  constraints?: unknown;
  bypassForMachineIdentities?: boolean;
  enforcementLevel?: EnforcementLevel;
  steps?: TPolicyStepRecord[];
  bypassers?: TApproverRecord[];
};

// The rules a scope's requests of one type must pass: ordered approval steps, who may bypass them, and how long
// an approval may last. Stored across approval_policies, its steps, step approvers and bypassers.
export class ApprovalPolicy {
  private constructor(
    readonly id: string,
    readonly projectId: string,
    readonly organizationId: string,
    readonly type: string,
    private currentName: string,
    private readonly isActive: boolean | null,
    private currentMaxRequestTtl: string | null,
    private currentConditions: TPolicyEnvelope<"conditions">,
    private currentConstraints: TPolicyEnvelope<"constraints">,
    private currentBypassForMachineIdentities: boolean,
    private currentEnforcementLevel: EnforcementLevel,
    readonly scopeType: string | null,
    readonly scopeId: string | null,
    readonly createdAt: Date,
    readonly updatedAt: Date,
    private currentSteps: PolicyStep[],
    private currentBypassers: Approver[],
    // A trigger bumps updatedAt on every row write, and a pending auto-approval compares it, so the store writes only
    // what changed.
    private readonly changes: TPolicyChanges = { row: false, steps: false, bypassers: false }
  ) {}

  static create(input: TCreateApprovalPolicyInput): ApprovalPolicy {
    PolicyStep.assertCanComplete(input.steps);
    const now = new Date();
    return ApprovalPolicy.restore({
      id: randomUUID(),
      projectId: input.projectId,
      organizationId: input.organizationId,
      type: input.type,
      name: input.name,
      isActive: true,
      maxRequestTtl: input.maxRequestTtl ?? null,
      conditions: { version: CURRENT_ENVELOPE_VERSION, conditions: input.conditions },
      constraints: { version: CURRENT_ENVELOPE_VERSION, constraints: input.constraints },
      bypassForMachineIdentities: input.bypassForMachineIdentities ?? false,
      enforcementLevel: input.enforcementLevel ?? EnforcementLevel.Hard,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      createdAt: now,
      updatedAt: now,
      steps: input.steps,
      bypassers: input.bypassers ?? []
    });
  }

  static restore(record: TApprovalPolicyRecord): ApprovalPolicy {
    return new ApprovalPolicy(
      record.id,
      record.projectId,
      record.organizationId,
      record.type,
      record.name,
      record.isActive,
      record.maxRequestTtl,
      record.conditions,
      record.constraints,
      record.bypassForMachineIdentities,
      record.enforcementLevel,
      record.scopeType,
      record.scopeId,
      record.createdAt,
      record.updatedAt,
      record.steps.map((step) => PolicyStep.restore(step)),
      record.bypassers.map((bypasser) => Approver.restore(bypasser))
    );
  }

  get name(): string {
    return this.currentName;
  }

  get maxRequestTtl(): string | null {
    return this.currentMaxRequestTtl;
  }

  get conditions(): unknown {
    return this.currentConditions.conditions;
  }

  get constraints(): unknown {
    return this.currentConstraints.constraints;
  }

  get enforcementLevel(): EnforcementLevel {
    return this.currentEnforcementLevel;
  }

  get bypassForMachineIdentities(): boolean {
    return this.currentBypassForMachineIdentities;
  }

  get steps(): TPolicyStepRecord[] {
    return this.currentSteps.map((step) => step.toJSON());
  }

  get bypassers(): TApproverRecord[] {
    return this.currentBypassers.map((bypasser) => bypasser.toJSON());
  }

  get stepCount(): number {
    return this.currentSteps.length;
  }

  // A policy with no approvers can only grant a request through its auto-approval rules.
  hasApprovers(): boolean {
    return this.currentSteps.some((step) => step.hasApprovers);
  }

  // Every approver of every step, for the notice that the request was decided without them.
  allApprovers(): TApproverRecord[] {
    return this.currentSteps.flatMap((step) => step.approvers);
  }

  // What a request raised now copies, so later edits never change a request in flight.
  snapshotSteps(): TPolicyStepRecord[] {
    return this.steps;
  }

  isOfType(type: string): boolean {
    return this.type === type;
  }

  rename(name: string): void {
    this.changes.row = true;
    this.currentName = name;
  }

  changeMaxRequestTtl(maxRequestTtl: string | null): void {
    this.changes.row = true;
    this.currentMaxRequestTtl = maxRequestTtl;
  }

  changeConditions(conditions: unknown): void {
    this.changes.row = true;
    this.currentConditions = { version: CURRENT_ENVELOPE_VERSION, conditions };
  }

  // The policy type merges an update with the stored constraints first when it needs to.
  changeConstraints(constraints: unknown): void {
    this.changes.row = true;
    this.currentConstraints = { version: CURRENT_ENVELOPE_VERSION, constraints };
  }

  changeSteps(steps: TPolicyStepRecord[]): void {
    PolicyStep.assertCanComplete(steps);
    this.changes.steps = true;
    this.currentSteps = steps.map((step) => PolicyStep.restore(step));
  }

  changeBypassers(bypassers: TApproverRecord[]): void {
    this.changes.bypassers = true;
    this.currentBypassers = bypassers.map((bypasser) => Approver.restore(bypasser));
  }

  changeEnforcement(level: EnforcementLevel): void {
    this.changes.row = true;
    this.currentEnforcementLevel = level;
  }

  changeMachineIdentityBypass(bypass: boolean): void {
    this.changes.row = true;
    this.currentBypassForMachineIdentities = bypass;
  }

  // When a request asking for this duration would expire, or undefined for one without a duration.
  resolveExpiry(requestDuration: string | null | undefined, now: Date = new Date()): Date | undefined {
    if (!requestDuration) return undefined;
    const ttlMs = ms(requestDuration);
    if (this.currentMaxRequestTtl && ttlMs > ms(this.currentMaxRequestTtl)) {
      throw new RuleViolationError({
        message: `Expiration time exceeds the maximum allowed TTL of ${this.currentMaxRequestTtl}`
      });
    }
    return new Date(now.getTime() + ttlMs);
  }

  // The default break-glass rule: only soft enforcement can be bypassed, and an empty bypass list means anyone may.
  // A policy type that reads the list the other way supplies its own rule.
  allowsBypassBy(identity: ApproverIdentity): boolean {
    if (this.currentEnforcementLevel !== EnforcementLevel.Soft) return false;
    if (this.currentBypassers.length === 0) return true;
    return identity.isNamedIn(this.bypassers);
  }

  // Whether the identity is on the bypass list itself, whatever the enforcement level.
  namesBypasser(identity: ApproverIdentity): boolean {
    return identity.isNamedIn(this.bypassers);
  }

  edit(changes: TPolicyEdit): void {
    if (changes.name !== undefined) this.rename(changes.name);
    if (changes.maxRequestTtl !== undefined) this.changeMaxRequestTtl(changes.maxRequestTtl);
    if (changes.conditions !== undefined) this.changeConditions(changes.conditions);
    if (changes.constraints !== undefined) this.changeConstraints(changes.constraints);
    if (changes.bypassForMachineIdentities !== undefined) {
      this.changeMachineIdentityBypass(changes.bypassForMachineIdentities);
    }
    if (changes.enforcementLevel !== undefined) this.changeEnforcement(changes.enforcementLevel);
    if (changes.steps !== undefined) this.changeSteps(changes.steps);
    if (changes.bypassers !== undefined) this.changeBypassers(changes.bypassers);
  }

  pendingChanges(): TPolicyChanges {
    return { ...this.changes };
  }

  // A decision planned from a read taken before its transaction is refused if the policy changed since.
  isUnchangedSince(updatedAt: Date): boolean {
    return this.updatedAt.getTime() === new Date(updatedAt).getTime();
  }

  toJSON(): TApprovalPolicyRecord {
    return {
      id: this.id,
      projectId: this.projectId,
      organizationId: this.organizationId,
      type: this.type,
      name: this.currentName,
      isActive: this.isActive,
      maxRequestTtl: this.currentMaxRequestTtl,
      conditions: this.currentConditions,
      constraints: this.currentConstraints,
      bypassForMachineIdentities: this.currentBypassForMachineIdentities,
      enforcementLevel: this.currentEnforcementLevel,
      scopeType: this.scopeType,
      scopeId: this.scopeId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      steps: this.steps,
      bypassers: this.bypassers
    };
  }
}
