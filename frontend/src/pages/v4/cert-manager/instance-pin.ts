import { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";

import {
  resolveCertManagerProjectId,
  setCertManagerActiveProjectCookie,
  setTabCertManagerProjectId
} from "@app/helpers/certManagerActiveProject";
import { projectKeys } from "@app/hooks/api";
import {
  certManagerInstanceKeys,
  fetchCertManagerInstanceState
} from "@app/hooks/api/certManagerInstance";
import { fetchUserWorkspaces } from "@app/hooks/api/projects/queries";

import { orgHref } from "../links";

// Several Certificate Manager queries are not keyed by project, so moving to another instance within
// one page load would show the previous instance's cached data. A full load starts from a clean cache.
const resolvedProjectIdByOrg = new Map<string, string>();

export const pinCertManagerInstance = async ({
  queryClient,
  orgId,
  pathname,
  href
}: {
  queryClient: QueryClient;
  orgId: string;
  pathname: string;
  href: string;
}) => {
  const base = orgHref(orgId, "/cert-manager");
  if (pathname !== base && !pathname.startsWith(`${base}/`)) {
    setTabCertManagerProjectId(null);
    return;
  }
  const [instance, memberProjects] = await Promise.all([
    queryClient.ensureQueryData({
      queryKey: certManagerInstanceKeys.state(orgId),
      queryFn: fetchCertManagerInstanceState
    }),
    // fetchQuery rather than ensureQueryData: joining a project invalidates this list, and a stale
    // copy would ignore the instance the user just joined.
    queryClient.fetchQuery({
      queryKey: projectKeys.getAllUserProjects(),
      queryFn: () => fetchUserWorkspaces(),
      staleTime: 60_000
    })
  ]);
  const projectId = resolveCertManagerProjectId({
    orgId,
    activeProjectId: instance.activeProjectId,
    memberProjectIds: memberProjects.map((project) => project.id)
  });
  if (!projectId) {
    setTabCertManagerProjectId(null);
    return;
  }
  setCertManagerActiveProjectCookie(orgId, projectId);
  setTabCertManagerProjectId(instance.isMultiInstance ? projectId : null);

  const previousProjectId = resolvedProjectIdByOrg.get(orgId);
  resolvedProjectIdByOrg.set(orgId, projectId);
  if (previousProjectId && previousProjectId !== projectId) {
    throw redirect({ href, reloadDocument: true });
  }
};
