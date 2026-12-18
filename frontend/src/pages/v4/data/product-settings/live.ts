import { useListAppConnections } from "@app/hooks/api/appConnections/queries";
import {
  useGetHoneyTokenConfig,
  useTestHoneyTokenConnection,
  useUpsertHoneyTokenConfig
} from "@app/hooks/api/honeyToken";
import { useSearchOrgIdentityMemberships } from "@app/hooks/api/identities/queries";
import { useGetOrganizationGroups } from "@app/hooks/api/organization/queries";
import {
  useDeleteProjectTemplate,
  useListProjectTemplates,
  useUpdateProjectTemplate
} from "@app/hooks/api/projectTemplates";
import {
  useCreateProjectTemplateV2,
  useDeleteProjectTemplateV2,
  useGetProjectTemplateLink,
  useGetProjectTemplateV2ById,
  useListProjectTemplatesV2,
  useUpdateProjectTemplateV2
} from "@app/hooks/api/projectTemplatesV2";
import { useGetOrgSubscription } from "@app/hooks/api/subscriptions/queries";
import { useGetOrgUsers } from "@app/hooks/api/users/queries";

import type { ProductSettingsAdapter } from "./contract";

export const productSettingsLive: ProductSettingsAdapter = {
  useSubscription: (orgId) => useGetOrgSubscription({ orgID: orgId }),
  useProjectTemplates: useListProjectTemplates,
  useUpdateProjectTemplate,
  useDeleteProjectTemplate,
  useProjectTemplatesV2: useListProjectTemplatesV2,
  useProjectTemplateV2: useGetProjectTemplateV2ById,
  useProjectTemplateLink: useGetProjectTemplateLink,
  useCreateProjectTemplateV2,
  useUpdateProjectTemplateV2,
  useDeleteProjectTemplateV2,
  useHoneyTokenConfig: (type) => useGetHoneyTokenConfig(type, { retry: false }),
  useUpsertHoneyTokenConfig,
  useTestHoneyTokenConnection,
  useAppConnections: () => useListAppConnections(),
  useOrgUsers: (orgId) => useGetOrgUsers(orgId),
  useOrgGroups: useGetOrganizationGroups,
  useSearchOrgIdentities: useSearchOrgIdentityMemberships
};
