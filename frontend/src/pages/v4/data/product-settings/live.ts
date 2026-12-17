import { useListAppConnections } from "@app/hooks/api/appConnections/queries";
import {
  useGetHoneyTokenConfig,
  useTestHoneyTokenConnection,
  useUpsertHoneyTokenConfig
} from "@app/hooks/api/honeyToken";
import { useSearchOrgIdentityMemberships } from "@app/hooks/api/identities/queries";
import { useGetOrganizationGroups } from "@app/hooks/api/organization/queries";
import {
  useCreateProjectTemplate,
  useDeleteProjectTemplate,
  useListProjectTemplates,
  useUpdateProjectTemplate
} from "@app/hooks/api/projectTemplates";
import {
  useApplyProjectTemplateV2,
  useCreateProjectTemplateV2,
  useDeleteProjectTemplateV2,
  useGetProjectTemplateV2ById,
  useListProjectTemplatesV2,
  useListProjectTemplateV2LinkedProjects,
  usePreviewProjectTemplateV2Apply,
  useUpdateProjectTemplateV2
} from "@app/hooks/api/projectTemplatesV2";
import { useGetOrgSubscription } from "@app/hooks/api/subscriptions/queries";
import { useGetOrgUsers } from "@app/hooks/api/users/queries";

import type { ProductSettingsAdapter } from "./contract";

export const productSettingsLive: ProductSettingsAdapter = {
  useSubscription: (orgId) => useGetOrgSubscription({ orgID: orgId }),
  useProjectTemplates: useListProjectTemplates,
  useCreateProjectTemplate,
  useUpdateProjectTemplate,
  useDeleteProjectTemplate,
  useProjectTemplatesV2: useListProjectTemplatesV2,
  useProjectTemplateV2: useGetProjectTemplateV2ById,
  useCreateProjectTemplateV2,
  useUpdateProjectTemplateV2,
  useDeleteProjectTemplateV2,
  useProjectTemplateV2LinkedProjects: useListProjectTemplateV2LinkedProjects,
  useProjectTemplateV2ApplyPreview: usePreviewProjectTemplateV2Apply,
  useApplyProjectTemplateV2,
  useHoneyTokenConfig: (type) => useGetHoneyTokenConfig(type, { retry: false }),
  useUpsertHoneyTokenConfig,
  useTestHoneyTokenConnection,
  useAppConnections: () => useListAppConnections(),
  useOrgUsers: (orgId) => useGetOrgUsers(orgId),
  useOrgGroups: useGetOrganizationGroups,
  useSearchOrgIdentities: useSearchOrgIdentityMemberships
};
