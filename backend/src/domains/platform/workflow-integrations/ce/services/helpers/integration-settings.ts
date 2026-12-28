import { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { ResourceLimit, ResourceLimits } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { WorkflowIntegrationProvider } from "../../models/enums";
import { WorkflowIntegration } from "../../models/workflow-integration";
import { TWorkflowIntegrationsStores, TWorkflowIntegrationStore } from "../dependencies";

export const assertWorkflowIntegrationWithinLimit = async (
  limits: ResourceLimits,
  workflowIntegrationStore: Pick<TWorkflowIntegrationStore, "countInOrgTreeOf">,
  orgId: string,
  { allowOneOver = false, ...readOptions }: TReadOptions & { allowOneOver?: boolean } = {}
) => {
  if (limits.max(ResourceLimit.WorkflowIntegrationsPerOrg) === null) return;
  limits.assertWithin({
    limit: ResourceLimit.WorkflowIntegrationsPerOrg,
    used: await workflowIntegrationStore.countInOrgTreeOf(orgId, readOptions),
    adding: allowOneOver ? 0 : 1,
    describe: (max) =>
      `Your organization and its sub-organizations already have the maximum of ${max} Slack and Microsoft Teams integrations. Delete integrations you no longer use before adding another.`
  });
};

// There is no permission subject for integrations: they are checked as org Settings.
export const assertOrgSettingsPermission = async (
  orgPermissionService: TOrgPermissionService,
  actor: TActorContext,
  action: OrgPermissionActions,
  orgId?: string
) => {
  const permission = await orgPermissionService.getOrgPermission({ actor, orgId });
  permission.assert({ action, subject: OrgPermissionSubjects.Settings });
};

// Any org's integration of this provider; another provider's id reads as missing. The integration services check the
// org afterwards with assertOrgSettingsPermission, so another org's id is refused by permission, not as missing.
export const findIntegrationOfProvider = async (
  workflowIntegrationStore: TWorkflowIntegrationStore,
  id: string,
  provider: WorkflowIntegrationProvider,
  notFoundMessage: string
): Promise<WorkflowIntegration> => {
  const integration = await workflowIntegrationStore.findById(id);
  if (!integration || !integration.isProvider(provider)) {
    throw new EntityNotFoundError({ message: notFoundMessage });
  }
  return integration;
};

export const renameIntegration = async (
  stores: TWorkflowIntegrationsStores,
  {
    id,
    slug,
    description,
    notFoundMessage
  }: { id: string; slug?: string; description?: string; notFoundMessage: string }
): Promise<WorkflowIntegration> => {
  const current = await stores.workflowIntegrationStore.findByIdForUpdate(id);
  if (!current) throw new EntityNotFoundError({ message: notFoundMessage });
  current.rename({ slug, description });
  await stores.workflowIntegrationStore.save(current);
  return current;
};
