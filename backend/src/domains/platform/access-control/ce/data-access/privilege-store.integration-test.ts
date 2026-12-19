import { randomUUID } from "node:crypto";

import { AccessScope, TableName } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { ActorType } from "@app/lib/auth/actor-types";
import { ApprovalPolicyType, ApprovalRequestGrantStatus } from "@app/services/approval-policy/approval-policy-enums";

import { Privilege } from "../models/privilege";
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

  const insertGrant = async (projectId: string, status: ApprovalRequestGrantStatus, requestId?: string) => {
    const [grant] = await h
      .db(TableName.ApprovalRequestGrants)
      .insert({ projectId, status, type: ApprovalPolicyType.SecretAccess, attributes: JSON.stringify({}), requestId })
      .returning("id");
    return grant.id as string;
  };

  privilegeStoreContract("PrivilegeStore", async () => ({
    store: store(),
    seed: new KnexGrantSeeder(h.db),
    newProject,
    newUser: async () => (await h.factories.user()).id,
    newGrantId: (projectId) => insertGrant(projectId, ApprovalRequestGrantStatus.Active),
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

  test("should report the approval grants behind deleted privileges and leave the grant rows to Approvals", async () => {
    // Setup
    const { orgId, projectId, userId } = await newProject();
    const [singleGrantId, scopedGrantId] = await Promise.all([
      insertGrant(projectId, ApprovalRequestGrantStatus.Active),
      insertGrant(projectId, ApprovalRequestGrantStatus.Active)
    ]);
    const [single] = await Promise.all(
      [singleGrantId, scopedGrantId].map(async (grantId, index) => {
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

    // Action
    const deletedOne = await store().deleteById(single.id);
    const deletedInScope = await store().deleteForActorInScope({
      scope: { scope: AccessScope.Project, orgId, projectId },
      actor: Actor.user(userId)
    });

    // Assert
    const grants = await h.db(TableName.ApprovalRequestGrants).whereIn("id", [singleGrantId, scopedGrantId]);
    expect(deletedOne?.grantId).toBe(singleGrantId);
    expect(deletedInScope).toEqual({ count: 1, grantIds: [scopedGrantId] });
    expect(grants.map((grant) => grant.status)).toEqual([
      ApprovalRequestGrantStatus.Active,
      ApprovalRequestGrantStatus.Active
    ]);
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
