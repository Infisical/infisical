import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, ProjectType, ProjectVersion, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";

import { countSecretManagerProjectIdentities } from "./secret-manager-identity-count-fns";

// Over real Postgres, with Projects and Access Control as they run.
describe("countSecretManagerProjectIdentities", () => {
  const h = setupIntegration();

  describe("counting", () => {
    const projectIn = async (orgId: string, overrides: { type?: ProjectType; version?: ProjectVersion } = {}) =>
      (
        await h.factories.project({
          orgId,
          type: ProjectType.SecretManager,
          version: ProjectVersion.V3,
          environments: [],
          ...overrides
        })
      ).project;

    const identityIn = async (orgId: string) => {
      const [row] = (await h
        .db(TableName.Identity)
        .insert({ name: `identity-${randomUUID()}`, orgId })
        .returning("id")) as {
        id: string;
      }[];
      return row.id;
    };

    const membership = (
      orgId: string,
      actor: { actorIdentityId?: string; actorGroupId?: string },
      scope: { projectId?: string; isActive?: boolean } = {}
    ) =>
      h.db(TableName.Membership).insert({
        scope: scope.projectId ? AccessScope.Project : AccessScope.Organization,
        scopeOrgId: orgId,
        scopeProjectId: scope.projectId ?? null,
        status: OrgMembershipStatus.Accepted,
        isActive: scope.isActive ?? true,
        ...actor
      });

    test("should count identities in live V3 Secrets Management projects, directly or through a group, once each", async () => {
      // Setup
      const org = await h.factories.organization();
      const otherOrg = await h.factories.organization();
      const counted = await projectIn(org.id);
      const pamProject = await projectIn(org.id, { type: ProjectType.PAM });
      const legacyProject = await projectIn(org.id, { version: ProjectVersion.V1 });
      const deletedProject = await projectIn(org.id);
      await h.db(TableName.Project).where({ id: deletedProject.id }).update({ deleteAfter: new Date() });
      const otherOrgProject = await projectIn(otherOrg.id);

      const [direct, viaGroup, inactive, orgScopeOnly, inPam, inLegacy, inDeleted, inOtherOrg] = await Promise.all([
        identityIn(org.id),
        identityIn(org.id),
        identityIn(org.id),
        identityIn(org.id),
        identityIn(org.id),
        identityIn(org.id),
        identityIn(org.id),
        identityIn(otherOrg.id)
      ]);
      const [group] = (await h
        .db(TableName.Groups)
        .insert({ orgId: org.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
        .returning("id")) as { id: string }[];
      await h.db(TableName.IdentityGroupMembership).insert([
        { groupId: group.id, identityId: direct },
        { groupId: group.id, identityId: viaGroup }
      ]);

      await membership(org.id, { actorIdentityId: direct }, { projectId: counted.id });
      await membership(org.id, { actorGroupId: group.id }, { projectId: counted.id });
      await membership(org.id, { actorIdentityId: inactive }, { projectId: counted.id, isActive: false });
      await membership(org.id, { actorIdentityId: orgScopeOnly });
      await membership(org.id, { actorIdentityId: inPam }, { projectId: pamProject.id });
      await membership(org.id, { actorIdentityId: inLegacy }, { projectId: legacyProject.id });
      await membership(org.id, { actorIdentityId: inDeleted }, { projectId: deletedProject.id });
      await membership(otherOrg.id, { actorIdentityId: inOtherOrg }, { projectId: otherOrgProject.id });
      const deps = {
        projectsService: buildProjectsModule(h.db).projectsService,
        membershipService: accessControlServices(h.db).membershipService
      };

      // Action
      const [count, otherOrgCount, emptyOrgCount] = await Promise.all([
        countSecretManagerProjectIdentities(deps, org.id),
        countSecretManagerProjectIdentities(deps, otherOrg.id),
        countSecretManagerProjectIdentities(deps, (await h.factories.organization()).id)
      ]);

      // Assert
      expect([count, otherOrgCount, emptyOrgCount]).toEqual([2, 1, 0]);
    });
  });
});
