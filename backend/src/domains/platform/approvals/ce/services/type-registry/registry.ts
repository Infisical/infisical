import { RuleViolationError } from "@app/domains/lib/errors";

import { ApprovalPolicyScope } from "../../models/enums";
import { TApprovalScope, TApprovalType } from "../dependencies";

export type TApprovalTypeRegistry = {
  register(type: TApprovalType): void;
  registerScope(scope: TApprovalScope): void;
  seal(): void;
  find(type: string): TApprovalType | undefined;
  // Throws RuleViolationError "Approvals are not configured for <type>".
  get(type: string): TApprovalType;
  findScope(scopeType: string | null | undefined): TApprovalScope | undefined;
};

// Products register their types and scopes at boot; approvals.start() seals the registry.
export class ApprovalTypeRegistry implements TApprovalTypeRegistry {
  private readonly types = new Map<string, TApprovalType>();

  private readonly scopes = new Map<string, TApprovalScope>();

  private sealed = false;

  register(type: TApprovalType): void {
    if (this.sealed) throw new Error(`Approval type '${type.type}' registered after the registry was sealed`);
    if (this.types.has(type.type)) throw new Error(`Approval type already registered for '${type.type}'`);
    this.types.set(type.type, type);
  }

  registerScope(scope: TApprovalScope): void {
    if (this.sealed) throw new Error(`Approval scope '${scope.scopeType}' registered after the registry was sealed`);
    if (scope.scopeType === ApprovalPolicyScope.Project) throw new Error("The project scope is built in");
    if (this.scopes.has(scope.scopeType)) throw new Error(`Approval scope already registered for '${scope.scopeType}'`);
    this.scopes.set(scope.scopeType, scope);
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

  findScope(scopeType: string | null | undefined): TApprovalScope | undefined {
    return scopeType ? this.scopes.get(scopeType) : undefined;
  }
}
