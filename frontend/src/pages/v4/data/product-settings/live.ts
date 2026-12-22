import { useListAppConnections } from "@app/hooks/api/appConnections/queries";
import {
  useGetHoneyTokenConfig,
  useTestHoneyTokenConnection,
  useUpsertHoneyTokenConfig
} from "@app/hooks/api/honeyToken";
import { useSearchOrgIdentityMemberships } from "@app/hooks/api/identities/queries";
import {
  useGetAllOrganizationGroups,
  useGetOrganizationGroups
} from "@app/hooks/api/organization/queries";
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
  useGetProjectTemplateLink,
  useGetProjectTemplateLinks,
  useGetProjectTemplateV2ApplyPreview,
  useGetProjectTemplateV2ById,
  useGetProjectTemplateV2Projects,
  useListProjectTemplatesV2,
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
  useProjectTemplateLink: useGetProjectTemplateLink,
  useProjectTemplateLinks: useGetProjectTemplateLinks,
  useCreateProjectTemplateV2,
  useUpdateProjectTemplateV2,
  useDeleteProjectTemplateV2,
  useProjectTemplateV2Projects: useGetProjectTemplateV2Projects,
  useProjectTemplateV2ApplyPreview: useGetProjectTemplateV2ApplyPreview,
  useApplyProjectTemplateV2,
  useHoneyTokenConfig: (type) => useGetHoneyTokenConfig(type, { retry: false }),
  useUpsertHoneyTokenConfig,
  useTestHoneyTokenConnection,
  useAppConnections: () => useListAppConnections(),
  useOrgUsers: (orgId) => useGetOrgUsers(orgId),
  useOrgGroups: useGetOrganizationGroups,
  useAllOrgGroups: useGetAllOrganizationGroups,
  useSearchOrgIdentities: useSearchOrgIdentityMemberships
};
