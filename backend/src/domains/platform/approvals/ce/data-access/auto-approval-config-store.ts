import { TableName } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { AutoApprovalConfig, TAutoApprovalRuleRecord } from "../models/auto-approval-config";
import { AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT, AutoApprovalBuiltInSubject } from "../models/enums";
import { TAutoApprovalConfigInput, TAutoApprovalConfigStore } from "../services/dependencies";

const I = TableName.ApprovalPolicyAutoApprovalInputs;
const R = TableName.ApprovalPolicyAutoApprovalRules;
const C = TableName.ApprovalPolicyAutoApprovalConditions;
const X = TableName.ApprovalPolicyAutoApprovalConditionContexts;

const toValues = (values: unknown) =>
  Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];

type TInputRow = { id: string; policyId: string; connectionId: string; subject: string; position: number };
type TRuleRow = { id: string; policyId: string; name: string; position: number };
type TConditionRow = {
  id: string;
  ruleId: string;
  position: number;
  inputId: string | null;
  connectionId: string | null;
  constraint: string;
  values: unknown;
  prompt: string | null;
};
type TContextRow = { conditionId: string; connectionId: string };

export class AutoApprovalConfigStore implements TAutoApprovalConfigStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByPolicyId(policyId: string, options?: TReadOptions): Promise<AutoApprovalConfig | null> {
    return (await this.findByPolicyIds([policyId], options)).get(policyId) ?? null;
  }

  async findByPolicyIds(policyIds: string[], options?: TReadOptions): Promise<Map<string, AutoApprovalConfig>> {
    const byPolicyId = new Map<string, AutoApprovalConfig>();
    if (!policyIds.length) return byPolicyId;
    try {
      const knex = this.connection.reader(options);
      const inputs = (await knex(I)
        .where(inList(knex, `${I}.policyId`, policyIds, "uuid"))
        .orderBy("position", "asc")) as TInputRow[];
      const rules = (await knex(R)
        .where(inList(knex, `${R}.policyId`, policyIds, "uuid"))
        .orderBy("position", "asc")) as TRuleRow[];
      const conditions = rules.length
        ? ((await knex(C)
            .where(
              inList(
                knex,
                `${C}.ruleId`,
                rules.map((rule) => rule.id),
                "uuid"
              )
            )
            .orderBy("position", "asc")) as TConditionRow[])
        : [];
      const contexts = conditions.length
        ? ((await knex(X)
            .where(
              inList(
                knex,
                `${X}.conditionId`,
                conditions.map((condition) => condition.id),
                "uuid"
              )
            )
            .orderBy("createdAt", "asc")
            .orderBy("connectionId", "asc")) as TContextRow[])
        : [];

      const inputById = new Map(inputs.map((input) => [input.id, input]));
      const entries = new Map<string, { inputs: AutoApprovalConfig["inputs"]; rules: TAutoApprovalRuleRecord[] }>();
      const entry = (policyId: string) => {
        let found = entries.get(policyId);
        if (!found) {
          found = { inputs: [], rules: [] };
          entries.set(policyId, found);
        }
        return found;
      };

      inputs.forEach((input) => {
        entry(input.policyId).inputs.push({ id: input.id, connectionId: input.connectionId, subject: input.subject });
      });
      rules.forEach((rule) => {
        entry(rule.policyId).rules.push({
          id: rule.id,
          name: rule.name,
          conditions: conditions
            .filter((condition) => condition.ruleId === rule.id)
            .map((condition) => {
              const input = condition.inputId ? inputById.get(condition.inputId) : undefined;
              const isAi = condition.prompt !== null && condition.prompt !== undefined;
              const isDevice =
                !input &&
                !isAi &&
                !condition.connectionId &&
                condition.constraint === AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT;
              let subject: string = input?.subject ?? AutoApprovalBuiltInSubject.Requester;
              if (isAi) subject = AutoApprovalBuiltInSubject.Ai;
              if (isDevice) subject = AutoApprovalBuiltInSubject.DevicePosture;
              return {
                id: condition.id,
                inputId: condition.inputId ?? null,
                connectionId: input?.connectionId ?? condition.connectionId ?? null,
                subject,
                constraint: condition.constraint,
                values: toValues(condition.values),
                prompt: condition.prompt ?? null,
                contextConnectionIds: contexts
                  .filter((context) => context.conditionId === condition.id)
                  .map((context) => context.connectionId)
              };
            })
        });
      });

      entries.forEach((value, policyId) =>
        byPolicyId.set(policyId, AutoApprovalConfig.restore({ policyId, ...value }))
      );
      return byPolicyId;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find approval policy auto-approval rules" });
    }
  }

  // Replaces a policy's inputs and rules, the way policy steps are replaced.
  async replace(policyId: string, config: TAutoApprovalConfigInput): Promise<void> {
    const inputKeys = new Set(config.inputs.map((input) => `${input.connectionId}:${input.subject}`));
    const builtInSubjects: string[] = [
      AutoApprovalBuiltInSubject.Ai,
      AutoApprovalBuiltInSubject.DevicePosture,
      AutoApprovalBuiltInSubject.Requester
    ];
    for (const rule of config.rules) {
      const unknown = rule.conditions.find(
        (condition) =>
          !builtInSubjects.includes(condition.subject) &&
          !inputKeys.has(`${condition.connectionId}:${condition.subject}`)
      );
      if (unknown) {
        throw new RuleViolationError({
          message: `Rule '${rule.name}' checks '${unknown.subject}', which is not in the policy's request form fields`
        });
      }
    }

    try {
      const knex = this.connection.writer();
      await knex(R).where({ policyId }).delete();
      await knex(I).where({ policyId }).delete();

      const inputs = config.inputs.length
        ? ((await knex(I)
            .insert(
              config.inputs.map((input, position) => ({
                policyId,
                position,
                connectionId: input.connectionId,
                subject: input.subject
              }))
            )
            .returning("*")) as TInputRow[])
        : [];
      const inputIdByKey = new Map(inputs.map((input) => [`${input.connectionId}:${input.subject}`, input.id]));

      const rules = config.rules.length
        ? ((await knex(R)
            .insert(config.rules.map((rule, position) => ({ policyId, position, name: rule.name })))
            .returning("*")) as TRuleRow[])
        : [];
      const ruleIdByPosition = new Map(rules.map((rule) => [rule.position, rule.id]));

      const conditionRows = [];
      for (const [rulePosition, rule] of config.rules.entries()) {
        for (const [position, condition] of rule.conditions.entries()) {
          const ruleId = ruleIdByPosition.get(rulePosition) as string;
          if (condition.subject === AutoApprovalBuiltInSubject.Ai) {
            conditionRows.push({
              ruleId,
              position,
              inputId: null,
              connectionId: null,
              constraint: condition.constraint,
              values: JSON.stringify(condition.values),
              prompt: condition.prompt ?? ""
            });
          } else if (condition.subject === AutoApprovalBuiltInSubject.DevicePosture) {
            conditionRows.push({
              ruleId,
              position,
              inputId: null,
              connectionId: null,
              constraint: condition.constraint,
              values: JSON.stringify([])
            });
          } else {
            const isRequester = condition.subject === AutoApprovalBuiltInSubject.Requester;
            const inputId = isRequester ? null : inputIdByKey.get(`${condition.connectionId}:${condition.subject}`);
            conditionRows.push({
              ruleId,
              position,
              inputId: inputId ?? null,
              connectionId: isRequester ? (condition.connectionId ?? null) : null,
              constraint: condition.constraint,
              values: JSON.stringify(condition.values)
            });
          }
        }
      }

      if (conditionRows.length) {
        const conditions = (await knex(C).insert(conditionRows).returning("*")) as TConditionRow[];
        const conditionIdByPosition = new Map(
          conditions.map((condition) => [`${condition.ruleId}:${condition.position}`, condition.id])
        );
        const contextRows = config.rules.flatMap((rule, rulePosition) =>
          rule.conditions.flatMap((condition, position) =>
            (condition.contextConnectionIds ?? []).map((connectionId) => ({
              conditionId: conditionIdByPosition.get(`${ruleIdByPosition.get(rulePosition)}:${position}`) as string,
              connectionId
            }))
          )
        );
        if (contextRows.length) await knex(X).insert(contextRows);
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Replace approval policy auto-approval rules" });
    }
  }
}
