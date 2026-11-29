import { AccessScope, OrgMembershipRole, OrgMembershipStatus, ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeOrganizationStoreContract, TOrganizationStoreFixture } from "../testing/organization-store-contract";
import { IncidentContactStore } from "./incident-contact-store";
import { OrganizationStore } from "./organization-store";

describe("Organization stores on Postgres", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TOrganizationStoreFixture> => {
    const connection = poolStoreConnection(h.db, () => h.db);
    return {
      organizationStore: new OrganizationStore(connection),
      incidentContactStore: new IncidentContactStore(connection),
      newOrg: async ({ rootOrgId, shouldUseNewPrivilegeSystem = true } = {}) =>
        (
          await h.factories.organization({
            shouldUseNewPrivilegeSystem,
            ...(rootOrgId ? { rootOrgId, parentOrgId: rootOrgId } : {})
          })
        ).id,
      newUser: async () => (await h.factories.user()).id,
      addUserMembership: async ({
        orgId,
        userId,
        role = OrgMembershipRole.Member,
        status = OrgMembershipStatus.Accepted,
        isActive = true
      }) => {
        const [membership] = await h
          .db(TableName.Membership)
          .insert({ scope: AccessScope.Organization, scopeOrgId: orgId, actorUserId: userId, status, isActive })
          .returning("id");
        await h.db(TableName.MembershipRole).insert({ membershipId: membership.id, role });
      },
      addPamProject: async (orgId) =>
        (await h.factories.project({ orgId, type: ProjectType.PAM, environments: [] })).project.id
    };
  };

  describeOrganizationStoreContract("postgres", postgresFixture);
});
