import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  ProjectPermissionApprovalRequestGrantActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

import { ApprovalGrant, TApprovalGrantRecord } from "../../models/approval-grant";
import { TApprovalRequestRecord } from "../../models/approval-request";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus
} from "../../models/enums";
import { TApprovalActor, TApprovalGrantView, TApprovalsStores, TRequesterFilter } from "../dependencies";
import { ApprovalContext, PRIMARY, TApprovalsPoolStores } from "../helpers/approval-context";
import { lockActiveGrantWith } from "../helpers/grant-lock";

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
  // Cancels a pending or approved request and revokes its active grants, as one decision. The caller has already
  // authorized the actor; the type's assertCanWithdraw decides whether the request still has anything to withdraw.
  withdrawRequest(
    requestId: string,
    input: { policyType: ApprovalPolicyType; actorId: string; revokedByUserId: string | null }
  ): Promise<{ request: TApprovalRequestRecord }>;
  // For a product that consumes a grant in its own transaction (a code signing operation).
  within(tx: TTransaction): TApprovalGrantTransaction;
};

export type TApprovalGrantTransaction = {
  // Active by stored status; one past its expiry is included, for the caller to judge and expire.
  listActive(filter: { type: string; projectId: string; grantee: TRequesterFilter }): Promise<TApprovalGrantView[]>;
  // Locks the grant until the caller commits. Null when it is gone or no longer active.
  lockActive(grantId: string): Promise<TApprovalGrantView | null>;
  // Marks an active grant expired: used up, or past its window. A grant another writer already closed is left as is.
  expire(grantId: string): Promise<void>;
  // Revokes an active grant for a product that authorized the revocation and undoes the access in the same
  // transaction (a secret access privilege). Null when the grant is gone or no longer active.
  revokeActive(grantId: string, revokedByUserId: string | null): Promise<TApprovalGrantView | null>;
};

const INSUFFICIENT_PRIVILEGES = "User has insufficient privileges";

export class ApprovalGrantService implements TApprovalGrantService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext,
    private readonly projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">
  ) {}

  // An active grant past its expiry reads as expired before the cleanup job marks it.
  private present(grant: ApprovalGrant): TApprovalGrantRecord {
    return { ...grant.toJSON(), status: grant.effectiveStatus(this.context.now()) };
  }

  private async assertCanReadProjectGrants(projectId: string, actor: TApprovalActor): Promise<void> {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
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
    // Read from the primary: a replica that hasn't seen an earlier revocation would report it as a conflict below.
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

    if (grant.status !== ApprovalRequestGrantStatus.Active) {
      throw new RuleViolationError({ message: "Grant is not active" });
    }

    const revoked = await this.transactionRunner.run(async ({ stores }) => {
      const locked = await stores.approvalGrantStore.findByIdForUpdate(grantId);
      if (locked?.status !== ApprovalRequestGrantStatus.Active) {
        throw new StateConflictError({ message: "Grant is not active" });
      }
      locked.revoke(actor.id, revocationReason, this.context.now());
      return stores.approvalGrantStore.save(locked);
    });

    await type?.afterGrantRevoked?.({ grant: revoked.toJSON(), actorId: actor.id });

    return { grant: revoked.toJSON(), request: request?.toJSON() ?? null };
  }

  async withdrawRequest(
    requestId: string,
    {
      policyType,
      actorId,
      revokedByUserId
    }: { policyType: ApprovalPolicyType; actorId: string; revokedByUserId: string | null }
  ) {
    const type = this.context.type(policyType);
    const now = this.context.now();
    const { request, revoked } = await this.transactionRunner.run(async ({ stores, tx }) => {
      const locked = await stores.approvalRequestStore.findByIdForUpdate(requestId);
      if (!locked || !locked.isOfType(policyType)) throw new EntityNotFoundError({ message: "Request not found" });

      const grants = await stores.approvalGrantStore.listByRequestIds([requestId]);
      const active: ApprovalGrant[] = [];
      for (const grant of grants.filter((candidate) => candidate.status === ApprovalRequestGrantStatus.Active)) {
        // eslint-disable-next-line no-await-in-loop
        const lockedGrant = await stores.approvalGrantStore.findByIdForUpdate(grant.id);
        if (lockedGrant?.status === ApprovalRequestGrantStatus.Active) active.push(lockedGrant);
      }
      type.assertCanWithdraw?.({ request: locked.toJSON(), activeGrants: active.map((grant) => grant.toJSON()), now });

      const revokedGrants: ApprovalGrant[] = [];
      for (const grant of active) {
        grant.revoke(revokedByUserId, null, now);
        // eslint-disable-next-line no-await-in-loop
        revokedGrants.push(await stores.approvalGrantStore.save(grant));
      }
      const wasPending = locked.isPending;
      locked.withdraw();
      const saved = await stores.approvalRequestStore.save(locked);
      if (wasPending) await this.context.emitWithin(tx, ApprovalRequestClosure.Cancelled, [saved]);
      return { request: saved, revoked: revokedGrants };
    });

    for (const grant of revoked) {
      // eslint-disable-next-line no-await-in-loop
      await type.afterGrantRevoked?.({ grant: grant.toJSON(), actorId });
    }
    return { request: request.toJSON() };
  }

  within(tx: TTransaction): TApprovalGrantTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      listActive: (filter) =>
        runner.run(async ({ stores }) =>
          (await stores.approvalGrantStore.list({ ...filter, status: ApprovalRequestGrantStatus.Active })).map(
            (grant) => grant.toJSON()
          )
        ),
      lockActive: (grantId) => lockActiveGrantWith(this.transactionRunner)(tx, grantId),
      expire: (grantId) =>
        runner.run(async ({ stores }) => {
          const grant = await stores.approvalGrantStore.findByIdForUpdate(grantId);
          if (grant?.status !== ApprovalRequestGrantStatus.Active) return;
          grant.expire();
          await stores.approvalGrantStore.save(grant);
        }),
      revokeActive: (grantId, revokedByUserId) =>
        runner.run(async ({ stores }) => {
          const grant = await stores.approvalGrantStore.findByIdForUpdate(grantId);
          if (grant?.status !== ApprovalRequestGrantStatus.Active) return null;
          grant.revoke(revokedByUserId, null, this.context.now());
          return (await stores.approvalGrantStore.save(grant)).toJSON();
        })
    };
  }

  // Project-level revoke covers every grant; without it, a grant on a registered scope (an Application) falls back to
  // that scope's own check.
  private async assertCanRevokeAtScope(
    grant: ApprovalGrant,
    requestScopeType: string | null,
    requestScopeId: string | null,
    actor: TApprovalActor
  ): Promise<void> {
    const permission = await this.projectPermissionService.getProjectPermission({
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
