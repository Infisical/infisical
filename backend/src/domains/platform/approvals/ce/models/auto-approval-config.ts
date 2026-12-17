export type TAutoApprovalInputRecord = { id: string; connectionId: string; subject: string };

export type TAutoApprovalConditionRecord = {
  id: string;
  inputId: string | null;
  connectionId: string | null;
  subject: string;
  constraint: string;
  values: string[];
  prompt: string | null;
  contextConnectionIds: string[];
};

export type TAutoApprovalRuleRecord = { id: string; name: string; conditions: TAutoApprovalConditionRecord[] };

export type TAutoApprovalConfigRecord = {
  policyId: string;
  inputs: TAutoApprovalInputRecord[];
  rules: TAutoApprovalRuleRecord[];
};

// The rules a policy auto-approves by and the request form fields they read. A policy without rules has none stored.
export class AutoApprovalConfig {
  private constructor(
    readonly policyId: string,
    readonly inputs: TAutoApprovalInputRecord[],
    readonly rules: TAutoApprovalRuleRecord[]
  ) {}

  static restore(record: TAutoApprovalConfigRecord): AutoApprovalConfig {
    return new AutoApprovalConfig(record.policyId, record.inputs, record.rules);
  }

  static empty(policyId: string): AutoApprovalConfig {
    return new AutoApprovalConfig(policyId, [], []);
  }

  get hasRules(): boolean {
    return this.rules.length > 0;
  }

  hasRule(ruleId: string): boolean {
    return this.rules.some((rule) => rule.id === ruleId);
  }

  toJSON(): TAutoApprovalConfigRecord {
    return { policyId: this.policyId, inputs: this.inputs, rules: this.rules };
  }
}
