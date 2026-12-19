import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import {
  AutoApprovalConfig,
  TAutoApprovalConditionRecord,
  TAutoApprovalConfigRecord
} from "../models/auto-approval-config";
import { AutoApprovalBuiltInSubject } from "../models/enums";
import { TAutoApprovalConfigInput, TAutoApprovalConfigStore } from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

export class InMemoryAutoApprovalConfigStore implements TAutoApprovalConfigStore {
  constructor(private readonly state: InMemoryApprovalsState) {}

  private get rows() {
    return this.state.rows.autoApprovalConfigs;
  }

  async findByPolicyId(policyId: string) {
    return (await this.findByPolicyIds([policyId])).get(policyId) ?? null;
  }

  async findByPolicyIds(policyIds: string[]) {
    const byPolicyId = new Map<string, AutoApprovalConfig>();
    policyIds.forEach((policyId) => {
      const row = this.rows.get(policyId);
      if (row && (row.inputs.length || row.rules.length))
        byPolicyId.set(policyId, AutoApprovalConfig.restore(clone(row)));
    });
    return byPolicyId;
  }

  // Builds the whole config before writing, so a refused one leaves the stored rules as they were, as the rollback of
  // the Postgres transaction does.
  async replace(policyId: string, config: TAutoApprovalConfigInput) {
    const inputs = config.inputs.map((input) => ({
      id: randomUUID(),
      connectionId: input.connectionId,
      subject: input.subject
    }));
    const rules = config.rules.map((rule) => ({
      id: randomUUID(),
      name: rule.name,
      conditions: rule.conditions.map((condition): TAutoApprovalConditionRecord => {
        const base = {
          id: randomUUID(),
          constraint: condition.constraint,
          contextConnectionIds: [...(condition.contextConnectionIds ?? [])].sort()
        };
        if (condition.subject === AutoApprovalBuiltInSubject.Ai) {
          return {
            ...base,
            inputId: null,
            connectionId: null,
            subject: AutoApprovalBuiltInSubject.Ai,
            values: [...condition.values],
            prompt: condition.prompt ?? ""
          };
        }
        if (condition.subject === AutoApprovalBuiltInSubject.DevicePosture) {
          return {
            ...base,
            inputId: null,
            connectionId: null,
            subject: AutoApprovalBuiltInSubject.DevicePosture,
            values: [],
            prompt: null
          };
        }
        if (condition.subject === AutoApprovalBuiltInSubject.Requester) {
          return {
            ...base,
            inputId: null,
            connectionId: condition.connectionId ?? null,
            subject: AutoApprovalBuiltInSubject.Requester,
            values: [...condition.values],
            prompt: null
          };
        }
        const input = inputs.find(
          (candidate) => candidate.connectionId === condition.connectionId && candidate.subject === condition.subject
        );
        if (!input) {
          throw new RuleViolationError({
            message: `Rule '${rule.name}' checks '${condition.subject}', which is not in the policy's request form fields`
          });
        }
        return {
          ...base,
          inputId: input.id,
          connectionId: input.connectionId,
          subject: input.subject,
          values: [...condition.values],
          prompt: null
        };
      })
    }));
    const record: TAutoApprovalConfigRecord = { policyId, inputs, rules };
    this.rows.set(policyId, record);
  }
}
