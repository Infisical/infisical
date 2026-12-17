import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  ProjectPermissionApprovalRequestGrantActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { ApprovalGrant, TApprovalGrantRecord } from "../../models/approval-grant";
import { TApprovalRequestRecord } from "../../models/approval-request";
import { ApprovalPolicyScope, ApprovalPolicyType } from "../../models/enums";
import { TApprovalActor, TApprovalsStores } from "../dependencies";
import { ApprovalContext, PRIMARY, TApprovalsPoolStores } from "../helpers/approval-context";

export type TApprovalGrantService = {
  listGrants(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    actor: TApprovalActor
  ): Promise<{ grants: TApprovalGrantRecord[]; projectId: string }>;
  getGrantById(grantId: string, actor: TApprovalActor): Promise<{ grant: TApprovalGrantRecord }>;
  revokeGrant(
    grantId: string,
    input: { revocationReason?: string },
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ): Promise<{ grant: TApprovalGrantRecord; request: TApprovalRequestRecord | null }>;
};

const INSUFFICIENT_PRIVILEGES = "User has insufficient privileges";

export class ApprovalGrantService implements TApprovalGrantService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext
  ) {}

  // An active grant past its expiry reads as expired before the cleanup job marks it.
  private present(grant: ApprovalGrant): TApprovalGrantRecord {
    return { ...grant.toJSON(), status: grant.effectiveStatus(this.context.now()) };
  }

  private async assertCanReadProjectGrants(projectId: string, actor: TApprovalActor): Promise<void> {
    const permission = await this.context.projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({
      action: ProjectPermissionApprovalRequestGrantActions.Read,
      subject: ProjectPermissionSub.ApprovalRequestGrants
    });
  }

  async listGrants(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    inputScopeId: string,
    actor: TApprovalActor
  ) {
    const { projectId, scopeType, scopeId } = await this.context.resolveScope(scope, inputScopeId, policyType);

    const registeredScope = this.context.registry.findScope(scope);
    const type = this.context.findType(policyType);
    if (registeredScope && inputScopeId) {
      if (!(await registeredScope.canReadGrants({ projectId, scopeId: inputScopeId, actor }))) {
        throw new PermissionDeniedError({ message: INSUFFICIENT_PRIVILEGES });
      }
    } else if (type?.canReadScope) {
      if (!(await type.canReadScope({ projectId, scopeId, actor }))) {
        throw new PermissionDeniedError({ message: INSUFFICIENT_PRIVILEGES });
      }
    } else {
      await this.assertCanReadProjectGrants(projectId, actor);
    }

    const grants = await this.stores.approvalGrantStore.listByScope({
      type: policyType,
      projectId,
      scopeType,
      scopeId
    });
    return { grants: grants.map((grant) => this.present(grant)), projectId };
  }

  async getGrantById(grantId: string, actor: TApprovalActor) {
    const grant = await this.stores.approvalGrantStore.findById(grantId);
    if (!grant) throw new EntityNotFoundError({ message: "Grant not found" });

    const type = this.context.findType(grant.type);
    if (type?.canReadScope) {
      const request = grant.requestId ? await this.stores.approvalRequestStore.findById(grant.requestId) : null;
      if (!(await type.canReadScope({ projectId: grant.projectId, scopeId: request?.scopeId ?? null, actor }))) {
        throw new PermissionDeniedError({ message: INSUFFICIENT_PRIVILEGES });
      }
    } else {
      await this.assertCanReadProjectGrants(grant.projectId, actor);
    }

    return { grant: this.present(grant) };
  }

  async revokeGrant(
    grantId: string,
    { revocationReason }: { revocationReason?: string },
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ) {
    // Read from the primary: the save below only lands on the status read here, so a lagging replica would refuse it.
    const grant = await this.stores.approvalGrantStore.findById(grantId, PRIMARY);
    if (!grant) throw new EntityNotFoundError({ message: "Grant not found" });

    if (grant.type !== policyType) {
      throw new RuleViolationError({ message: `Grant type mismatch: expected ${policyType}, got ${grant.type}` });
    }

    const request = grant.requestId ? await this.stores.approvalRequestStore.findById(grant.requestId) : null;
    const type = this.context.findType(grant.type);

    if (type?.revokeRefusedMessage) {
      throw new RuleViolationError({ message: type.revokeRefusedMessage });
    }

    if (type?.assertCanRevokeGrant) {
      await type.assertCanRevokeGrant({ grant: grant.toJSON(), request: request?.toJSON() ?? null, actor });
    } else {
      await this.assertCanRevokeAtScope(grant, request?.scopeType ?? null, request?.scopeId ?? null, actor);
    }

    grant.revoke(actor.id, revocationReason, this.context.now());
    const revoked = await this.transactionRunner.run(({ stores }) => stores.approvalGrantStore.save(grant));

    await type?.afterGrantRevoked?.({ grant: revoked.toJSON(), actorId: actor.id });

    return { grant: revoked.toJSON(), request: request?.toJSON() ?? null };
  }

  // Project-level revoke covers every grant; without it, a grant on a registered scope (an Application) falls back to
  // that scope's own check.
  private async assertCanRevokeAtScope(
    grant: ApprovalGrant,
    requestScopeType: string | null,
    requestScopeId: string | null,
    actor: TApprovalActor
  ): Promise<void> {
    const permission = await this.context.projectPermissionService.getProjectPermission({
      actor,
      projectId: grant.projectId
    });
    const check = {
      action: ProjectPermissionApprovalRequestGrantActions.Revoke,
      subject: ProjectPermissionSub.ApprovalRequestGrants
    } as const;
    if (permission.can(check)) return;

    const registeredScope = requestScopeId ? this.context.registry.findScope(requestScopeType) : undefined;
    if (registeredScope && requestScopeId) {
      await registeredScope.assertCanRevokeGrants({ projectId: grant.projectId, scopeId: requestScopeId, actor });
      return;
    }
    permission.assert(check);
  }
}
