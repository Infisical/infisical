import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { Permission, TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { buildAppConnections } from "@app/domains/platform/app-connections/ce/testing/build-app-connections";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionSet,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { AiModule } from "../module";
import { FakeAiModelClient } from "./fake-ai-model-client";

type TBuildOptions = {
  // Whether every actor may Connect to App Connections; the Settings permissions come from the actor's org roles.
  canConnect?: boolean;
};

// The real module over real org permissions, orgs in memory and a real Connection Access Service over in-memory
// connections, with a fake Anthropic client. `member(role)` makes an actor in a new org holding that org role.
export const buildAi = ({ canConnect = true }: TBuildOptions = {}) => {
  const access = buildAccessControl();
  const organizations = buildOrganizations(access);
  const { organizationsService, orgPermissionService, organizationStore } = organizations;
  if (!organizationsService) throw new Error("buildOrganizations needs Access Control's membership service");

  const connectionRules = Object.values(OrgPermissionAppConnectionActions).map((action) => ({
    action,
    subject: OrgPermissionSubjects.AppConnections
  }));
  const appConnections = buildAppConnections({
    orgPermission: canConnect ? Permission.fromRules({ rules: connectionRules }) : Permission.none()
  });
  const { connectionAccessService } = appConnections;

  const aiModelClient = new FakeAiModelClient();
  const module = new AiModule({
    orgPermissionService,
    organizationsService,
    connectionAccessService,
    aiModelClient
  });

  const knownOrgs = new Set<string>();
  const ensureOrg = (orgId: string) => {
    if (knownOrgs.has(orgId)) return;
    knownOrgs.add(orgId);
    organizationStore.add(actorOrg({ id: orgId }));
  };

  const member = async (
    role: OrgMembershipRole = OrgMembershipRole.Admin,
    orgId = randomUUID()
  ): Promise<TActorContext> => {
    ensureOrg(orgId);
    const userId = randomUUID();
    await access.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role }]
    });
    return actorContext({
      principal: userPrincipal({ id: userId }),
      org: actorOrg({ id: orgId })
    });
  };

  // An actor whose only org role is a custom one holding exactly these rules (none: no org permission at all).
  const memberWithRules = async (
    rules: TPermissionRule<OrgPermissionSet>[],
    orgId = randomUUID()
  ): Promise<TActorContext> => {
    ensureOrg(orgId);
    const userId = randomUUID();
    const role = await access.seed.role({
      owner: { orgId },
      slug: `custom-${randomUUID()}`,
      permissions: packRules(rules)
    });
    await access.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role: OrgMembershipRole.Custom, customRoleId: role.id }]
    });
    return actorContext({
      principal: userPrincipal({ id: userId }),
      org: actorOrg({ id: orgId })
    });
  };

  const addConnection = (
    orgId: string,
    overrides: {
      app?: AppConnectionProvider;
      name?: string;
      projectId?: string;
    } = {}
  ) => {
    ensureOrg(orgId);
    return appConnections.state.seed({
      app: AppConnectionProvider.Anthropic,
      name: `anthropic-${randomUUID()}`,
      method: "api-key",
      orgId,
      ...overrides
    });
  };

  const setAiSettings = async (orgId: string, settings: { connectionId: string | null; model: string | null }) => {
    ensureOrg(orgId);
    await organizationsService.updateAiSettings(orgId, settings);
  };

  return {
    module,
    orgAiConfigService: module.orgAiConfigService,
    aiService: module.aiService,
    aiModelClient,
    organizationsService,
    appConnections,
    member,
    memberWithRules,
    addConnection,
    setAiSettings
  };
};
