import { RuleViolationError } from "@app/domains/lib/errors";

import { TApprovalType } from "../dependencies";

export type TApprovalTypeRegistry = {
  register(type: TApprovalType): void;
  seal(): void;
  find(type: string): TApprovalType | undefined;
  // Throws RuleViolationError "Approvals are not configured for <type>".
  get(type: string): TApprovalType;
};

// Products register their types at boot; approvals.start() seals the registry.
export class ApprovalTypeRegistry implements TApprovalTypeRegistry {
  private readonly types = new Map<string, TApprovalType>();

  private sealed = false;

  register(type: TApprovalType): void {
    if (this.sealed) throw new Error(`Approval type '${type.type}' registered after the registry was sealed`);
    if (this.types.has(type.type)) throw new Error(`Approval type already registered for '${type.type}'`);
    this.types.set(type.type, type);
  }

  seal(): void {
    this.sealed = true;
  }

  find(type: string): TApprovalType | undefined {
    return this.types.get(type);
  }

  get(type: string): TApprovalType {
    const found = this.types.get(type);
    if (!found) throw new RuleViolationError({ message: `Approvals are not configured for ${type}` });
    return found;
  }
}
