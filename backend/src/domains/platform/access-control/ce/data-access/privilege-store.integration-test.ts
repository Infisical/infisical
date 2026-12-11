import { randomUUID } from "node:crypto";

import { AccessScope, TableName } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { ActorType } from "@app/lib/auth/actor-types";
import { ApprovalPolicyType, ApprovalRequestGrantStatus } from "@app/services/approval-policy/approval-policy-enums";

import { Privilege } from "../models/privilege";
import { accessControlServices } from "../testing/access-control-services";
import { KnexGrantSeeder } from "../testing/knex-grant-seeder";
import { privilegeStoreContract } from "../testing/privilege-store-contract";
import { PrivilegeStore } from "./privilege-store";

const readSecrets = [{ subject: "secrets", action: ["read"] }];

describe("PrivilegeStore on Postgres", () => {
  const h = setupIntegration();

  const store = () => new PrivilegeStore(poolStoreConnection(h.db, () => h.db));

  const newProject = async ({ orgId, deleteAfter }: { orgId?: string; deleteAfter?: Date } = {}) => {
    const org = orgId ? { id: orgId } : await h.factories.organization();
    const user = await h.factories.user();
    const { project, environments } = await h.factories.project({ orgId: org.id, deleteAfter });
    const [identity] = await h.db(TableName.Identity).insert({ orgId: org.id, name: "machine" }).returning("id");
    return {
      orgId: org.id,
      projectId: project.id,
      envId: environments[0].id,
      userId: user.id,
      identityId: identity.id
    };
  };

  privilegeStoreContract("PrivilegeStore", async () => ({
    store: store(),
    seed: new KnexGrantSeeder(h.db),
    newProject,
    newUser: async () => (await h.factories.user()).id,
    addFolderGrant: async ({ projectId, actor, name }) => {
      const [environment] = await h.db(TableName.Environment).where({ projectId }).select("id");
      const [folder] = await h
        .db(TableName.SecretFolder)
        .insert({ name: `folder-${randomUUID()}`, envId: environment.id })
        .returning("id");
      const [row] = await h
        .db(TableName.AdditionalPrivilege)
        .insert({
          name,
          projectId,
          folderId: folder.id,
          role: "viewer",
          isTemporary: false,
          permissions: JSON.stringify([]),
          [actor.type === ActorType.USER ? "actorUserId" : "actorIdentityId"]: actor.id
        })
        .returning("id");
      return row.id as string;
    }
  }));

  const insertGrant = async (projectId: string, status: ApprovalRequestGrantStatus, requestId?: string) => {
    const [grant] = await h
      .db(TableName.ApprovalRequestGrants)
      .insert({ projectId, status, type: ApprovalPolicyType.SecretAccess, attributes: JSON.stringify({}), requestId })
      .returning("id");
    return grant.id as string;
  };

  test("should revoke the active approval grant behind a deleted privilege, and leave a revoked one as it was", async () => {
    // Setup
    const { projectId, userId } = await newProject();
    const activeGrantId = await insertGrant(projectId, ApprovalRequestGrantStatus.Active);
    const expiredGrantId = await insertGrant(projectId, ApprovalRequestGrantStatus.Revoked);
    const [fromActive, fromExpired] = await Promise.all(
      [activeGrantId, expiredGrantId].map(async (grantId, index) => {
        const stored = await store().insert(
          Privilege.create({
            projectId,
            actor: Actor.user(userId),
            name: `granted-${index}`,
            rules: readSecrets,
            isTemporary: false
          })
        );
        await h.db(TableName.AdditionalPrivilege).where({ id: stored.id }).update({ grantId });
        return stored;
      })
    );
    const { privilegeService } = accessControlServices(h.db);

    // Action
    await privilegeService.deletePrivilege({ projectId, actor: Actor.user(userId), privilegeId: fromActive.id });
    await privilegeService.deletePrivilege({ projectId, actor: Actor.user(userId), privilegeId: fromExpired.id });

    // Assert
    const active = await h.db(TableName.ApprovalRequestGrants).where({ id: activeGrantId }).first();
    const expired = await h.db(TableName.ApprovalRequestGrants).where({ id: expiredGrantId }).first();
    expect(active?.status).toBe(ApprovalRequestGrantStatus.Revoked);
    expect(active?.revokedAt).not.toBeNull();
    expect(expired?.revokedAt).toBeNull();
  });

  test("should leave an expired approval grant as it was when its holder's privileges in the project are deleted", async () => {
    // Setup
    const { orgId, projectId, userId } = await newProject();
    const expiredGrantId = await insertGrant(projectId, ApprovalRequestGrantStatus.Expired);
    const stored = await store().insert(
      Privilege.create({
        projectId,
        actor: Actor.user(userId),
        name: "granted",
        rules: readSecrets,
        isTemporary: false
      })
    );
    await h.db(TableName.AdditionalPrivilege).where({ id: stored.id }).update({ grantId: expiredGrantId });

    // Action
    const deleted = await store().deleteForActorInScope({
      scope: { scope: AccessScope.Project, orgId, projectId },
      actor: Actor.user(userId)
    });

    // Assert
    const expired = await h.db(TableName.ApprovalRequestGrants).where({ id: expiredGrantId }).first();
    expect(deleted).toBe(1);
    expect(expired?.status).toBe(ApprovalRequestGrantStatus.Expired);
    expect(expired?.revokedAt).toBeNull();
  });

  test("should list the secret access request and its policy's approvers, direct and through a group", async () => {
    // Setup
    const { orgId, projectId, userId } = await newProject();
    const approver = await h.factories.user();
    const groupMember = await h.factories.user();
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId, name: "approvers", slug: "approvers" })
      .returning("id");
    await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId: groupMember.id });
    const [policy] = await h
      .db(TableName.ApprovalPolicies)
      .insert({
        projectId,
        organizationId: orgId,
        type: ApprovalPolicyType.SecretAccess,
        name: "policy",
        conditions: JSON.stringify({}),
        constraints: JSON.stringify({})
      })
      .returning("id");
    const [step] = await h
      .db(TableName.ApprovalPolicySteps)
      .insert({ policyId: policy.id, stepNumber: 1, requiredApprovals: 1 })
      .returning("id");
    await h.db(TableName.ApprovalPolicyStepApprovers).insert([
      { policyStepId: step.id, userId: approver.id },
      { policyStepId: step.id, groupId: group.id }
    ]);
    const [request] = await h
      .db(TableName.ApprovalRequests)
      .insert({
        projectId,
        organizationId: orgId,
        policyId: policy.id,
        requesterName: "requester",
        requesterEmail: "requester@example.com",
        type: ApprovalPolicyType.SecretAccess,
        status: "approved",
        currentStep: 1,
        requestData: JSON.stringify({})
      })
      .returning("id");
    const grantId = await insertGrant(projectId, ApprovalRequestGrantStatus.Active, request.id);
    const user = Actor.user(userId);
    const stored = await store().insert(
      Privilege.create({ projectId, actor: user, name: "approved", rules: readSecrets, isTemporary: false })
    );
    await h.db(TableName.AdditionalPrivilege).where({ id: stored.id }).update({ grantId });

    // Action
    const [listed] = await store().listForActorWithApprovalStatus({ projectId, actor: user });

    // Assert
    expect(listed.approval.isLinkedToAccessApproval).toBe(true);
    expect(listed.approval.accessApprovalRequestId).toBe(request.id);
    expect([...listed.approval.policyApproverUserIds].sort()).toEqual([approver.id, groupMember.id].sort());
    expect(await store().isLinkedToAccessApproval(stored.id)).toBe(true);
  });
});
