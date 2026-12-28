import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

export type TIacProjectSettingsRecord = {
  id: string;
  projectId: string;
  orgId: string;
  gatewayId: string | null;
  gatewayPoolId: string | null;
};

// One per project: the gateway or gateway pool that executes the runs of every stack in it.
export class IacProjectSettings {
  private constructor(private record: TIacProjectSettingsRecord) {}

  static create(input: { projectId: string; orgId: string }): IacProjectSettings {
    return new IacProjectSettings({
      id: randomUUID(),
      projectId: input.projectId,
      orgId: input.orgId,
      gatewayId: null,
      gatewayPoolId: null
    });
  }

  static restore(record: TIacProjectSettingsRecord): IacProjectSettings {
    return new IacProjectSettings({ ...record });
  }

  get id() {
    return this.record.id;
  }

  get projectId() {
    return this.record.projectId;
  }

  get executor(): { gatewayId: string | null; gatewayPoolId: string | null } {
    return { gatewayId: this.record.gatewayId, gatewayPoolId: this.record.gatewayPoolId };
  }

  get hasExecutor() {
    return Boolean(this.record.gatewayId || this.record.gatewayPoolId);
  }

  setExecutor(executor: { gatewayId: string | null; gatewayPoolId: string | null }): void {
    if (executor.gatewayId && executor.gatewayPoolId) {
      throw new RuleViolationError({ message: "Choose a gateway or a gateway pool as the executor, not both" });
    }
    this.record.gatewayId = executor.gatewayId;
    this.record.gatewayPoolId = executor.gatewayPoolId;
  }

  mayBeRunBy(scope: { gatewayId: string; gatewayPoolIds: string[] }): boolean {
    const { gatewayId, gatewayPoolId } = this.record;
    return gatewayId === scope.gatewayId || Boolean(gatewayPoolId && scope.gatewayPoolIds.includes(gatewayPoolId));
  }

  toJSON(): TIacProjectSettingsRecord {
    return { ...this.record };
  }
}
