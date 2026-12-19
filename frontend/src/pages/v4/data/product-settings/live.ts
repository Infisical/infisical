import { useMemo } from "react";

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
import { useGetOrgUserAccess, useGetOrgUsers } from "@app/hooks/api/users/queries";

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
  useOrgUserAccess: (orgId) => {
    const { data, isPending, error } = useGetOrgUserAccess(orgId);
    const users = useMemo(
      () =>
        data?.map(({ user, membership }) => ({
          id: membership?.id ?? user.id,
          user: {
            username: user.username,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName
          }
        })),
      [data]
    );
    return { data: users, isPending, error };
  },
  useAllOrgGroups: useGetAllOrganizationGroups,
  useSearchOrgIdentities: useSearchOrgIdentityMemberships
};
