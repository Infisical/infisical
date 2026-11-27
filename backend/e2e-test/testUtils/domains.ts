import type { Knex } from "knex";

import { AgentVaultProjectRoles } from "@app/domains/agent-vault/agent-vault/ee/module";
import { AccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ee/services/access-bundle-permission/service";
import { kmsProjectRoles } from "@app/domains/kms/kms/ce/module";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { PamProjectRoles } from "@app/domains/pam/pam/ce/module";
import { AccessControlModule } from "@app/domains/platform/access-control/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrganizationsModule } from "@app/domains/platform/organizations/ce/module";
import { ActorContextServiceWithFakeAudit } from "@app/domains/platform/organizations/ce/testing/actor-context-with-fake-audit";
import { ProjectsModule } from "@app/domains/platform/projects/ce/module";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";
import { SecretsModule } from "@app/domains/secrets-manager/secrets/ce/module";

// Permission domains on the test server's DB and key store, wired like createDomains but with cache markers off,
// so specs can check permissions without booting License, KMS or queues.
export const buildPermissionDomains = (db: Knex, keyStore: TDomainKeyStore) => {
  // These specs only read permissions, so the event emitter and the license are fakes.
  const accessControl = new AccessControlModule({
    db,
    keyStore,
    eventEmitterService: new FakeEventEmitterService(),
    cacheMarkerTtlSeconds: 0
  });
  const organizations = new OrganizationsModule({
    db,
    actorGrantsService: accessControl.actorGrantsService,
    roleService: accessControl.roleService,
    groupService: accessControl.groupService,
    membershipService: accessControl.membershipService,
    licenseService: new FakeLicenseService(),
    eventEmitterService: new FakeEventEmitterService(),
    defaultUserTokenExpiration: "90d"
  });
  const projects = new ProjectsModule({
    db,
    keyStore,
    actorGrantsService: accessControl.actorGrantsService,
    roleService: accessControl.roleService,
    groupService: accessControl.groupService,
    orgPermissionService: organizations.orgPermissionService,
    projectRoles: [new PamProjectRoles(), new AgentVaultProjectRoles(), kmsProjectRoles],
    cacheMarkerTtlSeconds: 0
  });
  const secrets = new SecretsModule({
    db,
    keyStore,
    projectPermissionService: projects.projectPermissionService,
    actorGrantsService: accessControl.actorGrantsService,
    groupService: accessControl.groupService,
    projectsService: projects.projectsService,
    // Only permissions are used here, so chat settings and notifications run on fakes.
    workflowIntegrationService: new FakeWorkflowIntegrationService(),
    chatDeliveryService: new FakeChatDeliveryService(),
    siteUrl: undefined,
    cacheMarkerTtlSeconds: 0
  });

  return {
    actorContextService: new ActorContextServiceWithFakeAudit(organizations.actorContextService),
    orgPermissionService: organizations.orgPermissionService,
    projectPermissionService: projects.projectPermissionService,
    secretsPermissionService: secrets.secretsPermissionService,
    accessBundlePermissionService: new AccessBundlePermissionService(
      projects.projectPermissionService,
      accessControl.actorGrantsService
    )
  };
};
