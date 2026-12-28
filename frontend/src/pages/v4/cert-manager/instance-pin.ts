import { QueryClient } from "@tanstack/react-query";
import { redirect, StaticDataRouteOption } from "@tanstack/react-router";

import {
  resolveCertManagerProjectId,
  setCertManagerActiveProjectCookie,
  setTabCertManagerProjectId
} from "@app/helpers/certManagerActiveProject";
import { fetchCertManagerInstanceAndMemberships } from "@app/hooks/api/certManagerInstance";

import { orgHref } from "../links";

// Several Certificate Manager queries are not keyed by project, so moving to another instance within
// one page load would show the previous instance's cached data. A full load starts from a clean cache.
const resolvedProjectIdByOrg = new Map<string, string>();

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    // The route redirects to the instance it picks, so pinning the remembered one first would only
    // reload the page through an instance it never shows.
    picksCertManagerInstance?: true;
  }
}

export const pinCertManagerInstance = async ({
  queryClient,
  orgId,
  pathname,
  href,
  matches
}: {
  queryClient: QueryClient;
  orgId: string;
  pathname: string;
  href: string;
  matches: readonly { staticData?: StaticDataRouteOption }[];
}) => {
  const base = orgHref(orgId, "/cert-manager");
  if (pathname !== base && !pathname.startsWith(`${base}/`)) {
    setTabCertManagerProjectId(null);
    return;
  }
  if (matches.some((match) => match.staticData?.picksCertManagerInstance)) return;
  const { instance, memberProjectIds } = await fetchCertManagerInstanceAndMemberships(
    queryClient,
    orgId
  );
  const projectId = resolveCertManagerProjectId({
    orgId,
    activeProjectId: instance.activeProjectId,
    memberProjectIds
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
