import { type ReactNode, useEffect } from "react";
import {
  keepPreviousData,
  QueryClientProvider,
  useQuery,
  useSuspenseQuery
} from "@tanstack/react-query";

import { userKeys } from "@app/hooks/api";
import {
  fetchOrganizationById,
  fetchOrganizations,
  organizationKeys
} from "@app/hooks/api/organization/queries";
import { useGetUserProjects } from "@app/hooks/api/projects/queries";
import { fetchUserDetails } from "@app/hooks/api/users/queries";
import { analytics } from "@app/lib/analytics";

import { V4PageLoader } from "../../V4PageLoader";
import { liveQueryClient } from "../live-query-client";
import { type V4Session, V4SessionContext } from "./contract";

export const LiveSessionProvider = ({
  organizationId,
  children
}: {
  organizationId: string;
  children: ReactNode;
}) => {
  const { data: user } = useSuspenseQuery({
    queryKey: userKeys.getUser,
    queryFn: fetchUserDetails
  });
  const { data: organization } = useQuery({
    queryKey: organizationKeys.getOrgById(organizationId),
    queryFn: () => fetchOrganizationById(organizationId),
    placeholderData: keepPreviousData
  });
  const { data: organizations } = useQuery({
    queryKey: organizationKeys.getUserOrganizations,
    queryFn: fetchOrganizations
  });
  const { data: projects = [] } = useGetUserProjects();
  const sessionOrgId = organization?.id;
  useEffect(() => {
    if (sessionOrgId) analytics.captureV4DailySession({ userId: user.id, orgId: sessionOrgId });
  }, [user.id, sessionOrgId]);
  if (!organization || !organizations) return <V4PageLoader />;
  const isSubOrganization =
    Boolean(organization.rootOrgId) && organization.id !== organization.rootOrgId;
  const isRootMember = organizations.some((entry) => entry.id === organization.rootOrgId);
  const rootId = isSubOrganization && isRootMember ? organization.rootOrgId! : organization.id;
  const listed = organizations.some((entry) => entry.id === rootId)
    ? organizations
    : [organization, ...organizations];
  const session: V4Session = {
    user: {
      id: user.id,
      superAdmin: user.superAdmin,
      name: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.username,
      email: user.email ?? user.username
    },
    organization: { id: organization.id, name: organization.name, isSubOrganization, rootId },
    organizations: [...listed]
      .sort((a, b) => Number(b.id === rootId) - Number(a.id === rootId))
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        group: entry.id === rootId ? "Current organization" : "Other organizations"
      })),
    projects: projects.map((project) => ({
      id: project.id,
      name: project.name,
      type: project.type
    }))
  };
  return (
    <QueryClientProvider client={liveQueryClient}>
      <V4SessionContext value={session}>{children}</V4SessionContext>
    </QueryClientProvider>
  );
};
